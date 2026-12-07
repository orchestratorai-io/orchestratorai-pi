import Foundation

/// Drives one Pi RPC process per launched run and mirrors the on-device run
/// store into published state. The store — not the RPC stream — is the source
/// of truth: the extension journals everything there, and this class only
/// listens to RPC for the deterministic `/orchestrator` reply and hard errors.
@MainActor
final class PiRunner: ObservableObject {
    @Published var runs: [RunRecord] = []
    @Published var checkpointsByRun: [String: [CheckpointRecord]] = [:]
    @Published var selectedRunId: String? {
        didSet {
            // Reads are off the main thread now: until the new run's arrive, show
            // nothing rather than the previous run's journal under the new title.
            guard selectedRunId != oldValue else { return }
            status = "Ready"
            events = []
            stepOutputs = []
            liveText = []
            evaluations = []
            reviewChecks = [:]
            reportRevisions = []
        }
    }
    @Published var events: [RunEventRecord] = []
    @Published var evaluations: [EvaluationRecord] = []
    @Published var stepOutputs: [RunStore.StepOutput] = []
    @Published var liveText: [RunStore.LiveText] = []
    /// The selected run's saved checklist ticks (see `AttorneyReviewItem.reviewedIDs`).
    @Published var reviewChecks: [String: Bool] = [:]
    @Published private(set) var reportRevisions: [ReportRevision] = []
    @Published private(set) var followUpRunId: String?
    @Published private(set) var followUpResults: [String: FollowUpResult] = [:]

    struct FollowUpResult {
        let requestID: UUID
        let stage: String
        let historical: Bool
        let version: Int?
        let error: String?
    }

    @Published var evaluationCounts: [String: (block: Int, review: Int, pass: Int)] = [:]
    @Published var status = "Ready"
    @Published var isRunning = false
    @Published var errorMessage: String?
    @Published private(set) var failedRunDeletions: Set<String> = []
    @Published private(set) var storeUnavailable = false
    @Published private(set) var isOpeningStore = false

    private(set) var store: RunStore?
    private let trustFile: URL?
    private let followUpTimeoutDuration: Duration
    private var projectDirectory: URL?
    private var storeOpenID: UUID?
    private var storeOpenQueues: [URL: (queue: DispatchQueue, lastOpenID: UUID)] = [:]
    private var process: Process?
    private var inputPipe: Pipe?
    private var outputPipe: Pipe?
    private var followUpProcess: Process?
    private var followUpProcessGroup: Int32?
    private var followUpOutput: Pipe?
    private var followUpTimeout: Task<Void, Never>?
    private var activeRunId: String?
    private var activeRunStore: RunStore?
    /// Whether the active run has been observed live since this process launched it.
    /// Until it has, a non-live store state means "the extension has not written yet",
    /// not "the run is over".
    private var activeRunWentLive = false
    /// Whether the extension has answered the current `/orchestrator` launch command.
    private var launchReplied = false
    private var launchWatchdog: Task<Void, Never>?
    // Store change notification: SQLite in WAL mode appends to <db>-wal on every
    // commit, so watching that file (and the db, for checkpoints) with a
    // dispatch source wakes us on writes instead of polling. A slow fallback
    // timer covers the rare case where the -wal file is recreated.
    private var storeWatchers: [DispatchSourceFileSystemObject] = []
    private var fallbackTimer: Timer?
    private var refreshCoalescer: DispatchWorkItem?

    init(trustFile: URL? = nil, followUpTimeoutDuration: Duration = .seconds(150)) {
        self.trustFile = trustFile
        self.followUpTimeoutDuration = followUpTimeoutDuration
    }

    var selectedRun: RunRecord? {
        runs.first { $0.id == selectedRunId }
    }

    private var isViewingActiveRun: Bool {
        guard let activeRunId, let activeRunStore else { return false }
        return selectedRunId == activeRunId && store?.path == activeRunStore.path
    }

    func checkpoints(for runId: String) -> [CheckpointRecord] {
        checkpointsByRun[runId] ?? []
    }

    func reviewState(for run: RunRecord) -> ReviewState {
        store?.reviewState(for: run, checkpoints: checkpoints(for: run.id)) ?? .queued
    }

    /// The most severe rubric decision recorded for a run: block > review > pass; nil when no rubric ran.
    func worstDecision(for runId: String) -> String? {
        guard let counts = evaluationCounts[runId] else { return nil }
        if counts.block > 0 { return "block" }
        if counts.review > 0 { return "review" }
        if counts.pass > 0 { return "pass" }
        return nil
    }

    var attentionRuns: [RunRecord] {
        runs.filter { reviewState(for: $0).needsAttention || reviewState(for: $0).isLive }
    }

    var completedRuns: [RunRecord] {
        runs.filter { reviewState(for: $0) == .approved }
    }

    // MARK: Store

    @discardableResult
    func attach(projectDirectory: URL) async -> Bool {
        let project = projectDirectory.standardizedFileURL.resolvingSymlinksInPath()
        let switchingWorkspace = self.projectDirectory != project
        guard switchingWorkspace || !isOpeningStore else { return false }

        let openID = UUID()
        storeOpenID = openID
        if switchingWorkspace { failedRunDeletions.removeAll() }
        isOpeningStore = true
        stopWatching()
        refreshCoalescer?.cancel()
        store = nil
        reader = nil
        readInFlight = false
        readQueued = false
        if switchingWorkspace {
            tearDownFollowUp()
            followUpResults = [:]
            selectedRunId = nil
            status = "Ready"
            errorMessage = nil
            storeUnavailable = false
            apply(RunSnapshot())
        }
        self.projectDirectory = project

        let selected = selectedRunId
        let activeRunId = self.activeRunId
        let activeStorePath = activeRunStore?.path
        // A locked journal must not delay another workspace. Keep opens for the
        // same journal ordered if the user switches away and back during an open.
        let queue = storeOpenQueues[project]?.queue ?? DispatchQueue(label: "ai.orchestrator.pi.store-open", qos: .userInitiated)
        storeOpenQueues[project] = (queue, openID)
        let opened: (RunStore, RunStore, RunSnapshot)? = await withCheckedContinuation { continuation in
            queue.async {
                // Use separate connections so refreshes cannot join the writer's transactions.
                guard let store = RunStore(projectDirectory: project),
                      let reader = RunStore(projectDirectory: project) else {
                    continuation.resume(returning: nil)
                    return
                }
                Self.markOrphanedRuns(in: store, activeRunId: activeStorePath == store.path ? activeRunId : nil)
                continuation.resume(returning: (store, reader, RunSnapshot.load(from: reader, selectedRunId: selected)))
            }
        }

        if storeOpenQueues[project]?.lastOpenID == openID {
            storeOpenQueues.removeValue(forKey: project)
        }
        // Another project can be attached while SQLite waits for a lock.
        guard storeOpenID == openID else { return false }
        defer {
            storeOpenID = nil
            isOpeningStore = false
        }
        guard let (store, reader, snapshot) = opened else {
            apply(RunSnapshot(selectedRunId: selectedRunId))
            storeUnavailable = true
            return false
        }
        self.store = store
        self.reader = reader
        apply(snapshot)
        if selectedRunId == nil, let first = runs.first?.id {
            select(runId: first)
        } else if selectedRunId != selected {
            refresh()
        }
        schedulePolling()
        storeUnavailable = false
        return true
    }

    func retryOpeningStore() async -> Bool {
        guard storeUnavailable, !isOpeningStore, let projectDirectory else { return false }
        return await attach(projectDirectory: projectDirectory)
    }

    /// Re-reads the store off the main thread and publishes it. A run streaming text
    /// asks for this several times a second; at most one read is in flight and one
    /// more queued, so bursts collapse instead of piling up.
    func refresh() {
        guard let reader else { return }
        if readInFlight {
            readQueued = true
            return
        }
        readInFlight = true
        let selected = selectedRunId
        Self.readQueue.async {
            let snapshot = RunSnapshot.load(from: reader, selectedRunId: selected)
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    guard self.reader === reader else { return }
                    self.readInFlight = false
                    self.apply(snapshot)
                    if self.readQueued {
                        self.readQueued = false
                        self.refresh()
                    }
                }
            }
        }
    }

    private static let readQueue = DispatchQueue(label: "ai.orchestrator.pi.store-reads", qos: .userInitiated)
    private var reader: RunStore?
    private var readInFlight = false
    private var readQueued = false

    private func apply(_ snapshot: RunSnapshot) {
        runs = snapshot.runs
        checkpointsByRun = snapshot.checkpointsByRun
        evaluationCounts = snapshot.evaluationCounts
        // Lists read for a run that is no longer selected would show under the wrong
        // run; changing the selection cleared them, and the queued read brings the new ones.
        if snapshot.selectedRunId == selectedRunId {
            events = snapshot.events
            stepOutputs = snapshot.stepOutputs
            liveText = snapshot.liveText
            evaluations = snapshot.evaluations
            reviewChecks = snapshot.reviewChecks
            reportRevisions = snapshot.reportRevisions
        } else {
            readQueued = true
        }
        if activeRunStore?.path == store?.path, let activeRunId, let run = runs.first(where: { $0.id == activeRunId }) {
            let state = reviewState(for: run)
            if isViewingActiveRun { status = state.label }
            // Only tear the process down once the run has actually been live under it.
            // A resume launches Pi against a run the store still has as `stopped`, and
            // `launchPi` ends by refreshing — so this used to kill the Pi process it had
            // just started, before the extension had written a single row. The button
            // did nothing at all, with no error, while the same RPC worked from a shell.
            if state.isLive {
                activeRunWentLive = true
            } else if activeRunWentLive {
                // finishActiveProcess also lets go of the run: left set, every later
                // refresh kept writing this finished run's state into `status`.
                finishActiveProcess()
            }
        }
    }

    private func schedulePolling() {
        stopWatching()
        guard let store else { return }
        for name in Self.watchedJournalFiles {
            // The -wal file may not exist until the first write; the fallback timer re-arms us.
            guard let fd = Self.openWatchedFile(inProject: store.projectDirectory, named: name) else { continue }
            let source = DispatchSource.makeFileSystemObjectSource(fileDescriptor: fd, eventMask: [.write, .extend, .delete, .rename], queue: .main)
            source.setEventHandler { [weak self] in
                guard let self else { return }
                let flags = source.data
                self.scheduleRefresh()
                if flags.contains(.delete) || flags.contains(.rename) {
                    // The file was replaced (e.g. WAL checkpoint/truncate); re-open our watchers.
                    self.schedulePolling()
                }
            }
            source.setCancelHandler { close(fd) }
            source.resume()
            storeWatchers.append(source)
        }
        fallbackTimer = Timer.scheduledTimer(withTimeInterval: 10.0, repeats: true) { [weak self] _ in
            Task { @MainActor in
                guard let self else { return }
                self.refresh()
                // Re-arm if the -wal appeared after we started (first write of a fresh store).
                // The probe is the same pinned, nonblocking open: a link at `data` or at
                // the -wal is never followed, and a pipe there never stalls the main actor.
                if self.storeWatchers.count < 2, let store = self.store,
                   let probe = Self.openWatchedFile(inProject: store.projectDirectory, named: RunStore.databaseName + "-wal") {
                    _ = close(probe)
                    self.schedulePolling()
                }
            }
        }
    }

    nonisolated static let watchedJournalFiles = [RunStore.databaseName, RunStore.databaseName + "-wal"]

    /// Opens `<project>/data/<name>` (the journal or its -wal) for change notification
    /// only, and returns the descriptor (the caller closes it) or nil. The project folder
    /// is opened by path, so links above it (such as /var on macOS) still work; `data`
    /// and the file are opened inside it with `O_NOFOLLOW`, so a link at either is never
    /// followed out of the project. Runs on the main actor: a pipe planted at any step
    /// must not block the open waiting for a writer, so every open is nonblocking and
    /// only a regular file is watched.
    nonisolated static func openWatchedFile(inProject projectDirectory: URL, named name: String) -> Int32? {
        guard DurableFile.Entry.isValidName(name) else { return nil }
        let folderFlags = O_SEARCH | O_DIRECTORY | O_NONBLOCK | O_CLOEXEC
        let project = DurableFile.retryingInterrupts { open(projectDirectory.path, folderFlags) }
        guard project >= 0 else { return nil }
        defer { _ = close(project) }
        let data = DurableFile.retryingInterrupts { openat(project, "data", folderFlags | O_NOFOLLOW) }
        guard data >= 0 else { return nil }
        defer { _ = close(data) }
        let fd = DurableFile.retryingInterrupts { openat(data, name, O_EVTONLY | O_NONBLOCK | O_NOFOLLOW | O_CLOEXEC) }
        guard fd >= 0 else { return nil }
        var info = stat()
        guard DurableFile.retryingInterrupts({ fstat(fd, &info) }) == 0, info.st_mode & S_IFMT == S_IFREG else {
            _ = close(fd)
            return nil
        }
        return fd
    }

    /// Coalesce bursts of writes (a run emits many events in quick succession) into one refresh.
    private func scheduleRefresh() {
        refreshCoalescer?.cancel()
        let work = DispatchWorkItem { [weak self] in self?.refresh() }
        refreshCoalescer = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.15, execute: work)
    }

    private func stopWatching() {
        for source in storeWatchers { source.cancel() }
        storeWatchers.removeAll()
        fallbackTimer?.invalidate()
        fallbackTimer = nil
    }

    func select(runId: String?) {
        selectedRunId = runId
        refresh()
    }

    // MARK: Launch

    func start(workflow: WorkflowDefinition, params: [String: String], sourceDocument: String, model: String) {
        let runId = UUID().uuidString.lowercased()
        let documentTitle = sourceDocument.hasPrefix("/")
            ? URL(fileURLWithPath: sourceDocument).deletingPathExtension().lastPathComponent
            : sourceDocument
        let request: [String: Any] = [
            "runId": runId,
            "workflow": workflow.id,
            "title": "\(workflow.title) — \(documentTitle)",
            "sourceDocument": sourceDocument,
            "params": params,
            "model": model
        ]
        launchPi(command: "start", request: request, runId: runId, model: model)
    }

    /// Crash-resume: the extension rebuilds the remainder of the stored flow from the
    /// completed steps' values (and any attorney overrides) and starts it under the same run id.
    /// `model` is what the "Local model" box holds; see `ResumeModel.choose`.
    func resume(run: RunRecord, project: URL, model picked: String, fallbackModel: String) {
        guard project.standardizedFileURL.resolvingSymlinksInPath() == projectDirectory,
              store?.run(id: run.id)?.createdAt == run.createdAt else { return }
        let model = ResumeModel.choose(picked: picked, runModel: run.model, fallback: fallbackModel)
        launchPi(command: "resume", request: ["runId": run.id, "model": model], runId: run.id, model: model)
    }

    /// One Pi RPC process per launch; `/orchestrator <command> {json}` is the only thing sent.
    private func launchPi(command: String, request: [String: Any], runId: String, model: String) {
        guard !isOpeningStore, let projectDirectory else { return }
        // A launched process needs its own journal for a durable native Stop.
        guard let launchStore = store else {
            errorMessage = "Could not open the run journal. Restore access and use Retry in the journal card before starting a workflow."
            return
        }
        let transport: (Process, Pipe, Pipe)
        do {
            transport = try makePiTransport(projectDirectory: projectDirectory, model: model)
        } catch {
            errorMessage = error.localizedDescription
            return
        }
        guard stop() else { return }
        errorMessage = nil
        guard let json = try? JSONSerialization.data(withJSONObject: request),
              let jsonText = String(data: json, encoding: .utf8) else {
            errorMessage = "Could not encode the launch request."
            return
        }

        activeRunId = runId
        activeRunStore = launchStore
        activeRunWentLive = false
        launchReplied = false
        selectedRunId = runId
        isRunning = true
        status = "Starting Pi…"

        let (process, input, output) = transport
        let buffer = LineBuffer()

        output.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            guard !data.isEmpty else { return }
            self?.consume(data, from: process, buffer: buffer)
        }

        process.terminationHandler = { [weak self] process in
            Task { @MainActor in
                guard let self else { return }
                // The callback may outlive this launch, even if a newer process has the same run ID.
                // Record termination in the store that owned this process.
                guard self.process === process else { return }
                self.outputPipe?.fileHandleForReading.readabilityHandler = nil
                self.isRunning = false
                if process.terminationStatus == PiEnvironment.runtimePreflightExit && self.isViewingActiveRun {
                    self.status = "Pi runtime unavailable"
                    self.errorMessage = PiEnvironment.runtimeSetupMessage + " Run .pi/runtime/pi --check for details."
                }
                if let activeRunId = self.activeRunId, let run = launchStore.run(id: activeRunId), run.isLive {
                    let reason = process.terminationStatus == 0
                        ? "Pi exited before the workflow finished."
                        : "Pi stopped (exit \(process.terminationStatus)). Check that Ollama is running and the model is available."
                    launchStore.markOrphaned(runId: activeRunId, message: reason)
                    if self.isViewingActiveRun { self.errorMessage = reason }
                }
                self.activeRunId = nil
                self.activeRunStore = nil
                self.refresh()
            }
        }

        do {
            try process.run()
            self.process = process
            inputPipe = input
            outputPipe = output
            send(["type": "prompt", "id": runId, "message": "/orchestrator \(command) \(jsonText)"])
            status = command == "resume" ? "Resuming workflow…" : "Launching workflow…"
            armLaunchWatchdog(command: command, runId: runId)
        } catch {
            isRunning = false
            activeRunId = nil
            activeRunStore = nil
            status = "Unavailable"
            errorMessage = "Could not start Pi: \(error.localizedDescription)"
        }
        refresh()
    }

    private enum LaunchError: LocalizedError {
        case untrustedProject, missingRuntime

        var errorDescription: String? {
            switch self {
            case .untrustedProject: return "Allow Pi to use this folder before launching a workflow or follow-up."
            case .missingRuntime: return PiEnvironment.runtimeSetupMessage
            }
        }
    }

    private func makePiTransport(projectDirectory: URL, model: String) throws -> (Process, Pipe, Pipe) {
        let trustFile = trustFile ?? PiEnvironment.trustFile(for: projectDirectory)
        // The workspace owns the launcher itself, so enforce current trust before Pi can run.
        guard PiEnvironment.isProjectTrusted(projectDirectory, trustFile: trustFile) else {
            throw LaunchError.untrustedProject
        }
        guard let piPath = PiEnvironment.findPiExecutable(projectDirectory: projectDirectory) else {
            throw LaunchError.missingRuntime
        }
        let process = Process()
        let input = Pipe()
        let output = Pipe()
        process.executableURL = URL(fileURLWithPath: piPath)
        process.arguments = ["--mode", "rpc", "--approve", "--no-session"] + LocalModelReference(model).arguments
        process.currentDirectoryURL = projectDirectory
        var environment = PiEnvironment.processEnvironment(piExecutable: piPath, projectDirectory: projectDirectory)
        // A workspace .env cannot select a different trust profile for the child.
        environment["PI_CODING_AGENT_DIR"] = trustFile.deletingLastPathComponent().path
        process.environment = environment
        process.standardInput = input
        process.standardOutput = output
        process.standardError = output
        return (process, input, output)
    }

    /// The follow-up transport has its own process and never owns the workflow's run ID.
    func followUp(run: RunRecord, project: URL, stage: String, topics: String, requestID: UUID, model: String) {
        guard followUpProcess == nil, let projectDirectory,
              project.standardizedFileURL.resolvingSymlinksInPath() == projectDirectory,
              store?.run(id: run.id)?.createdAt == run.createdAt else { return }
        followUpResults[run.id] = nil
        let transport: (Process, Pipe, Pipe)
        do {
            transport = try makePiTransport(projectDirectory: projectDirectory, model: model)
        } catch {
            followUpResults[run.id] = FollowUpResult(requestID: requestID, stage: stage, historical: false, version: nil, error: error.localizedDescription)
            return
        }

        let (process, input, output) = transport
        let buffer = LineBuffer()
        let rpcID = requestID.uuidString.lowercased()
        followUpProcess = process
        followUpOutput = output
        followUpRunId = run.id
        output.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            guard !data.isEmpty else { return }
            for line in buffer.append(data) {
                Task { @MainActor in
                    guard let self, self.followUpProcess === process, self.projectDirectory == projectDirectory,
                          let event = try? JSONSerialization.jsonObject(with: line) as? [String: Any] else { return }
                    if let error = Self.promptRejection(event, id: rpcID) {
                        self.finishFollowUp(runId: run.id, requestID: requestID, stage: stage, error: error)
                        return
                    }
                    guard let reply = Self.orchestratorReply(event), reply["op"] as? String == "follow-up",
                          reply["runId"] as? String == run.id,
                          reply["requestId"] as? String == rpcID else { return }
                    self.finishFollowUp(
                        runId: run.id, requestID: requestID, stage: stage,
                        version: reply["stage"] as? String == stage ? reply["version"] as? Int : nil,
                        historical: reply["historical"] as? Bool == true, error: reply["error"] as? String
                    )
                }
            }
        }
        process.terminationHandler = { [weak self] process in
            Task { @MainActor in
                guard let self, self.followUpProcess === process, self.projectDirectory == projectDirectory else { return }
                let error = process.terminationStatus == PiEnvironment.runtimePreflightExit
                    ? PiEnvironment.runtimeSetupMessage + " Run .pi/runtime/pi --check for details."
                    : "Pi exited before confirming the result. Retry this request."
                self.finishFollowUp(runId: run.id, requestID: requestID, stage: stage, error: error)
            }
        }

        do {
            let request: [String: String] = [
                "runId": run.id, "stage": stage, "topics": topics, "requestId": rpcID
            ]
            let json = String(decoding: try JSONSerialization.data(withJSONObject: request), as: UTF8.self)
            var data = try JSONSerialization.data(withJSONObject: ["type": "prompt", "id": rpcID, "message": "/orchestrator follow-up \(json)"])
            data.append(0x0A)
            try process.run()
            // Record ownership before sending a request. Delegated workers may still
            // be in the group after the launcher exits and its PID is reaped.
            let pid = process.processIdentifier
            if ProcessTree.ownsGroup(pid: pid) { followUpProcessGroup = pid }
            try input.fileHandleForWriting.write(contentsOf: data)
            followUpTimeout = Task { @MainActor [weak self, followUpTimeoutDuration] in
                try? await Task.sleep(for: followUpTimeoutDuration)
                guard !Task.isCancelled, let self, self.followUpProcess === process, self.projectDirectory == projectDirectory else { return }
                self.finishFollowUp(
                    runId: run.id, requestID: requestID, stage: stage,
                    error: "Pi did not confirm the result in time. Retry this request."
                )
            }
        } catch {
            finishFollowUp(runId: run.id, requestID: requestID, stage: stage, error: "Could not send follow-up to Pi. \(error.localizedDescription)")
        }
    }

    private func tearDownFollowUp() {
        followUpTimeout?.cancel()
        followUpTimeout = nil
        followUpOutput?.fileHandleForReading.readabilityHandler = nil
        // Teardown ends the request even when a worker is stuck handling SIGTERM.
        if let followUpProcessGroup {
            killpg(followUpProcessGroup, SIGKILL)
        } else if let followUpProcess, followUpProcess.isRunning {
            kill(followUpProcess.processIdentifier, SIGKILL)
        }
        followUpProcessGroup = nil
        followUpProcess = nil
        followUpOutput = nil
        followUpRunId = nil
    }

    private func finishFollowUp(
        runId: String, requestID: UUID, stage: String, version: Int? = nil, historical: Bool = false, error: String? = nil
    ) {
        tearDownFollowUp()
        followUpResults[runId] = FollowUpResult(
            requestID: requestID, stage: stage, historical: historical, version: version,
            error: error ?? (version == nil ? "Pi returned an incomplete follow-up reply. Retry this request." : nil)
        )
        refresh()
    }

    /// Give up on a launch the extension never answers (see `LaunchWatchdog`).
    private func armLaunchWatchdog(command: String, runId: String) {
        launchWatchdog?.cancel()
        // Monotonic, like Task.sleep: a wall-clock step (NTP) can neither end the wait early
        // nor make it read as not yet due and exit, leaving "Launching workflow…" up for good.
        let clock = ContinuousClock()
        let started = clock.now
        launchWatchdog = Task { @MainActor [weak self] in
            var wait = LaunchWatchdog.timeout
            while true {
                try? await Task.sleep(for: .seconds(wait), clock: clock)
                guard !Task.isCancelled, let self, self.activeRunId == runId else { return }
                let live = self.activeRunStore?.run(id: runId)?.isLive == true && self.activeRunWentLive
                let elapsed = LaunchWatchdog.seconds(clock.now - started)
                switch LaunchWatchdog.verdict(elapsed: elapsed, replied: self.launchReplied, runWentLive: live, command: command) {
                case .timedOut(let message):
                    if self.isViewingActiveRun {
                        self.errorMessage = message
                        self.status = "Could not launch"
                    }
                    self.finishActiveProcess()
                    self.activeRunId = nil
                    self.refresh()
                    return
                case .done:
                    return
                case .keepWaiting:
                    // Woke early: wait out the rest instead of giving up silently.
                    wait = LaunchWatchdog.remaining(elapsed: elapsed)
                }
            }
        }
    }

    /// A run left "running" with no live Pi behind it (the app quit, a script ended) can only be
    /// resumed, never finished on its own. Called on attach. Runs launched by scripts are not this
    /// process's children, so this asks whether the Pi that owns the run is still alive.
    private nonisolated static func markOrphanedRuns(in store: RunStore, activeRunId: String?) {
        let now = Date()
        for run in store.runs() where run.isLive && run.id != activeRunId {
            let lastEvent = store.events(runId: run.id).last.flatMap { RunLiveness.parseISO($0.at) }
            if RunLiveness.isOrphaned(run: run, lastEventAt: lastEvent, now: now, pidAlive: RunLiveness.processAlive) {
                store.markOrphaned(runId: run.id, message: "No live Pi process behind this run (found at launch). Resume to finish it.")
            }
        }
    }

    @discardableResult
    func stop() -> Bool {
        if let activeRunId, process?.isRunning == true {
            // Native Stop owns both the journal transition and the process teardown.
            // Keep Pi available for a retry if the run and its gates could not be saved.
            guard activeRunStore?.markStoppedByUser(runId: activeRunId) == true else {
                errorMessage = "Could not save the interruption. Retry Stop."
                refresh()
                return false
            }
            errorMessage = nil
        }
        finishActiveProcess()
        refresh()
        return true
    }

    private func finishActiveProcess() {
        launchWatchdog?.cancel()
        launchWatchdog = nil
        outputPipe?.fileHandleForReading.readabilityHandler = nil
        if let process, process.isRunning {
            ProcessTree.terminate(pid: process.processIdentifier)
            process.terminate()
        }
        process = nil
        inputPipe = nil
        outputPipe = nil
        activeRunStore = nil
        isRunning = false
        activeRunId = nil
    }


    // MARK: Attorney decisions

    func decideGate(_ selection: JournalSelection, checkpoint: CheckpointRecord, approved: Bool, comment: String) -> Bool {
        guard checkpoint.isGate, checkpoint.runId == selection.runId,
              let journal = selectedJournal(for: selection) else { return false }
        return saveDecision(in: journal, checkpoint: checkpoint, approved: approved, comment: comment)
    }

    struct JournalSelection {
        fileprivate let runId: String
        fileprivate let journal: RunStore
    }

    func journalSelection(for runId: String) -> JournalSelection? {
        guard runId == selectedRunId, let store else { return nil }
        return JournalSelection(runId: runId, journal: store)
    }

    private func selectedJournal(for selection: JournalSelection) -> RunStore? {
        // An action belongs to the journal that rendered it, even if another
        // project has the same run ID. Returning to a run in this journal is valid.
        guard selection.runId == selectedRunId, store === selection.journal else { return nil }
        return selection.journal
    }

    func decideFinalReview(_ selection: JournalSelection, checkpoint: CheckpointRecord, approved: Bool, comment: String) -> Bool {
        guard checkpoint.kind == "final_review", checkpoint.runId == selection.runId,
              let journal = selectedJournal(for: selection) else { return false }
        return saveDecision(in: journal, checkpoint: checkpoint, approved: approved, comment: comment)
    }

    private func saveDecision(in journal: RunStore, checkpoint: CheckpointRecord, approved: Bool, comment: String) -> Bool {
        let decision = Self.decision(approved: approved, comment: comment)
        let saved = journal.decide(checkpointId: checkpoint.id, status: decision.status, comment: decision.comment)
        if !saved { errorMessage = "Could not save the attorney decision. If the checkpoint is still pending, try again." }
        refresh()
        return saved
    }

    /// What a decision stores. The comment is the attorney's note exactly as typed
    /// (trimmed), because the next step receives it verbatim: in cross-exam it is the
    /// witness's answer. The approval is recorded only in `status`; nothing like
    /// "Approved by attorney." is ever added to the text.
    nonisolated static func decision(approved: Bool, comment: String) -> (status: String, comment: String) {
        (approved ? "approved" : "changes_requested", comment.trimmingCharacters(in: .whitespacesAndNewlines))
    }

    /// The attorney ticked or unticked a checklist item; shown at once, saved in the store.
    func setReviewed(_ selection: JournalSelection, itemId: String, reviewed: Bool) {
        guard let journal = selectedJournal(for: selection) else { return }
        if journal.setReviewCheck(runId: selection.runId, itemId: itemId, checked: reviewed) {
            reviewChecks[itemId] = reviewed
        }
        refresh()
    }

    func overrideStep(runId: String, stepIndex: Int, text: String, note: String?) {
        store?.setStepOverride(runId: runId, stepIndex: stepIndex, text: text, note: note)
        refresh()
    }

    func clearOverride(runId: String, stepIndex: Int) {
        store?.clearStepOverride(runId: runId, stepIndex: stepIndex)
        refresh()
    }

    func reopenReview(_ selection: JournalSelection) {
        guard let journal = selectedJournal(for: selection) else { return }
        journal.reopenFinalReview(runId: selection.runId)
        refresh()
    }

    func deleteRun(_ run: RunRecord) {
        guard let store else { return }
        if run.id == activeRunId, store.path == activeRunStore?.path, !stop() { return }
        // Collect the session files before the journal that names them is deleted.
        let files = store.sessionFiles(runId: run.id)
        defer { refresh() }
        guard store.deleteRun(id: run.id) else {
            failedRunDeletions.insert(run.id)
            return
        }
        failedRunDeletions.remove(run.id)
        if followUpRunId == run.id { tearDownFollowUp() }
        SessionFiles.remove(files)
        followUpResults[run.id] = nil
        if selectedRunId == run.id { selectedRunId = nil }
    }

    // MARK: RPC plumbing

    private func send(_ command: [String: Any]) {
        guard let inputPipe, JSONSerialization.isValidJSONObject(command) else { return }
        do {
            var data = try JSONSerialization.data(withJSONObject: command)
            data.append(0x0A)
            try inputPipe.fileHandleForWriting.write(contentsOf: data)
        } catch {
            errorMessage = "Could not send the request to Pi: \(error.localizedDescription)"
        }
    }

    private nonisolated func consume(_ data: Data, from process: Process, buffer: LineBuffer) {
        for line in buffer.append(data) {
            Task { @MainActor in
                guard self.process === process else { return }
                self.handle(line: line)
            }
        }
    }

    /// Pi can reject a prompt during preflight, before the extension produces a reply.
    /// A successful prompt response only acknowledges dispatch.
    private static func promptRejection(_ event: [String: Any], id: String) -> String? {
        guard event["type"] as? String == "response", event["command"] as? String == "prompt",
              event["id"] as? String == id, event["success"] as? Bool == false else { return nil }
        return event["error"] as? String ?? "Pi rejected the request."
    }

    private static func orchestratorReply(_ event: [String: Any]) -> [String: Any]? {
        guard event["type"] as? String == "message_start",
              let message = event["message"] as? [String: Any],
              message["customType"] as? String == "orchestrator:reply",
              let content = message["content"] as? String else { return nil }
        return try? JSONSerialization.jsonObject(with: Data(content.utf8)) as? [String: Any]
    }

    private func handle(line: Data) {
        guard let event = try? JSONSerialization.jsonObject(with: line) as? [String: Any],
              let type = event["type"] as? String else { return }
        // The process still owns its lifecycle when the attorney opens another matter.
        // Only the selected run's transport may publish status and alerts into its view.
        let showFeedback = isViewingActiveRun
        switch type {
        case "response":
            guard !launchReplied, let activeRunId, let error = Self.promptRejection(event, id: activeRunId) else { return }
            if showFeedback {
                errorMessage = error
                status = "Could not launch"
            }
            finishActiveProcess()
            refresh()
        case "message_start":
            guard let reply = Self.orchestratorReply(event) else { return }
            if ["start", "resume"].contains(reply["op"] as? String ?? "") {
                launchReplied = true
                launchWatchdog?.cancel()
                launchWatchdog = nil
            }
            if reply["ok"] as? Bool == true {
                if showFeedback {
                    status = reply["op"] as? String == "resume" ? "Workflow resumed" : "Workflow running"
                    if let warnings = reply["warnings"] as? [String], !warnings.isEmpty {
                        errorMessage = "Pi warnings: " + warnings.joined(separator: " · ")
                    }
                }
            } else {
                if showFeedback {
                    errorMessage = reply["error"] as? String ?? "The workflow could not be started."
                    status = "Failed"
                }
                finishActiveProcess()
            }
            refresh()
        case "extension_error" where showFeedback:
            let detail = (event["error"] as? String) ?? (event["message"] as? String)
            errorMessage = detail.map { "Pi extension error: \($0)" } ?? "Pi extension error."
        case "extension_ui_request" where showFeedback:
            if event["method"] as? String == "notify",
               event["notifyType"] as? String == "error",
               let message = event["message"] as? String {
                errorMessage = message
            }
        default:
            break
        }
    }

    private final class LineBuffer: @unchecked Sendable {
        private var data = Data()
        private let lock = NSLock()

        func append(_ incoming: Data) -> [Data] {
            lock.lock()
            defer { lock.unlock() }
            data.append(incoming)
            var lines: [Data] = []
            while let newline = data.firstIndex(of: 0x0A) {
                lines.append(Data(data[..<newline]))
                data.removeSubrange(...newline)
            }
            return lines
        }
    }
}

/// Ends a Pi process and everything it started. Pi's delegated agents are its
/// children, and they start processes of their own; killing only Pi's direct
/// children (the old `pkill -P`) left those grandchildren running. Foundation's
/// `Process` starts Pi as the leader of its own process group, so signalling the
/// group reaches every descendant that did not leave it; direct children that did
/// are signalled as before.
enum ProcessTree {
    /// Whether `pid` leads a process group of its own that is not the app's
    /// (signalling the app's own group would end the app).
    nonisolated static func ownsGroup(pid: Int32) -> Bool {
        guard pid > 0 else { return false }
        let group = getpgid(pid)
        return group == pid && group != getpgrp()
    }

    nonisolated static func terminate(pid: Int32, signal: Int32 = SIGTERM) {
        guard pid > 0 else { return }
        // The group first, while Pi is certainly alive: once its children die it may
        // exit and be reaped, and then its group can no longer be looked up.
        if ownsGroup(pid: pid) { killpg(pid, signal) }
        let killer = Process()
        killer.executableURL = URL(fileURLWithPath: "/usr/bin/pkill")
        killer.arguments = ["-\(signal)", "-P", String(pid)]
        try? killer.run()
        killer.waitUntilExit()
    }
}
