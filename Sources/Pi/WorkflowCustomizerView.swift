import SwiftUI

struct WorkflowCustomizerView: View {
    let customizer: WorkflowCustomization
    let onSave: (WorkflowCustomization.Version) -> Void

    @Environment(\.dismiss) private var dismiss
    @State var draft: WorkflowCustomization.Draft
    @State private var saveFailure: WorkflowCustomization.SaveFailure?

    private var issues: [String] { customizer.issues(in: draft) }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            VStack(alignment: .leading, spacing: 4) {
                Text(draft.restores != nil ? "Restore Workflow"
                     : draft.previous == nil
                     ? (draft.recipe.isTemplate ? "New Workflow" : "Duplicate & Customize")
                     : "Customize Workflow")
                    .font(.title2.weight(.semibold))
                Text("Based on \(draft.recipe.launch.title). Saved versions appear under Custom Workflows.")
                    .foregroundStyle(.secondary)
                if let note = draft.restoreNote {
                    Text(note)
                        .font(.callout)
                        .foregroundStyle(.orange)
                        .accessibilityIdentifier("customizer.restore_note")
                }
            }
            .padding(20)

            Divider()
            HSplitView {
                editor
                    .frame(minWidth: 330)
                preview
                    .frame(minWidth: 300)
            }
            Divider()

            VStack(alignment: .leading, spacing: 8) {
                if let issue = issues.first ?? saveFailure?.message {
                    Label(issue, systemImage: "exclamationmark.circle")
                        .foregroundStyle(.red)
                        .accessibilityIdentifier("customizer.issue")
                }
                HStack {
                    Text(".pi/workflows")
                        .font(.caption.monospaced())
                        .foregroundStyle(.secondary)
                    Spacer()
                    Button("Cancel", role: .cancel) { dismiss() }
                        .accessibilityIdentifier("customizer.cancel")
                    Button(draft.previous == nil && draft.restores == nil ? "Save Workflow" : "Save New Version") {
                        do {
                            let version = try customizer.save(draft)
                            onSave(version)
                            dismiss()
                        } catch {
                            saveFailure = WorkflowCustomization.SaveFailure(error: error)
                        }
                    }
                    .buttonStyle(.borderedProminent)
                    .disabled(!issues.isEmpty)
                    .accessibilityIdentifier("customizer.save")
                }
            }
            .padding(16)
        }
        .frame(minWidth: 740, idealWidth: 880, minHeight: 540, idealHeight: 620)
        .onChange(of: draft.values) { previous, current in
            saveFailure = saveFailure?.afterEdit(idChanged: previous.slug != current.slug)
        }
    }

    private var editor: some View {
        Form {
            Section("Workflow") {
                TextField("Title", text: $draft.values.title)
                    .accessibilityIdentifier("customizer.title")
                TextField("Workflow ID", text: $draft.values.slug)
                    .disabled(draft.previous != nil || draft.restores != nil)
                    .accessibilityIdentifier("customizer.slug")
                TextField("Description", text: $draft.values.description, axis: .vertical)
                    .lineLimit(2...5)
                    .accessibilityIdentifier("customizer.description")
            }
            Section("Launch Defaults") {
                ForEach(draft.recipe.launch.fields) { field in
                    let value = Binding(
                        get: { draft.values.defaults[field.param] ?? "" },
                        set: { draft.values.defaults[field.param] = $0 }
                    )
                    switch field.kind {
                    case .choice:
                        Picker(field.label, selection: value) {
                            ForEach(field.options, id: \.self) { Text($0).tag($0) }
                        }
                        .accessibilityIdentifier("customizer.default.\(field.param)")
                    case .line:
                        TextField(field.label, text: value)
                            .accessibilityIdentifier("customizer.default.\(field.param)")
                    case .text:
                        TextField(field.label, text: value, axis: .vertical)
                            .lineLimit(2...5)
                            .accessibilityIdentifier("customizer.default.\(field.param)")
                    }
                }
            }
        }
        .formStyle(.grouped)
    }

    private var changeSummary: some View {
        let summary = customizer.changes(in: draft)
        return VStack(alignment: .leading, spacing: 6) {
            Text(summary.changes.isEmpty
                 ? "No changes from \(summary.baseline)"
                 : "Changes from \(summary.baseline)")
                .font(.subheadline.weight(.semibold))
                .accessibilityIdentifier("customizer.changes.heading")
            ForEach(summary.changes) { change in
                VStack(alignment: .leading, spacing: 2) {
                    Text(change.label)
                        .font(.caption.weight(.semibold))
                    Text(WorkflowCustomization.Change.display(change.from))
                        .strikethrough()
                        .foregroundStyle(.secondary)
                        .lineLimit(2)
                    Text(WorkflowCustomization.Change.display(change.to))
                        .lineLimit(2)
                }
                .font(.caption)
                .accessibilityElement(children: .combine)
                .accessibilityIdentifier("customizer.change.\(change.id)")
            }
            Text(draft.recipe.hasReportGuards
                 ? "Steps, agents, and report guards stay as reviewed."
                 : "Steps and agents stay as reviewed.")
                .font(.caption)
                .accessibilityIdentifier("customizer.changes.unchanged")
                .foregroundStyle(.secondary)
        }
    }

    private var reportChecks: some View {
        let checks = draft.recipe.reportChecks
        return VStack(alignment: .leading, spacing: 8) {
            Text("Report Checks")
                .font(.subheadline.weight(.semibold))
            if checks.isEmpty {
                Text(draft.recipe.hasUnreadableReportGuards
                     ? WorkflowCustomization.ReportCheck.unreadable
                     : WorkflowCustomization.ReportCheck.none)
                    .font(.caption)
                    .foregroundStyle(draft.recipe.hasUnreadableReportGuards ? Color.orange : Color.secondary)
                    .accessibilityIdentifier("customizer.checks.empty")
            } else {
                Text("Run on the \(checks[0].step) step's report. \(WorkflowCustomization.ReportCheck.howChecked)")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                ForEach(checks) { check in
                    HStack(alignment: .top, spacing: 8) {
                        Image(systemName: "checkmark.shield")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .padding(.top, 3)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(check.title)
                            Text(check.detail)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    }
                    .accessibilityElement(children: .combine)
                    .accessibilityIdentifier("customizer.check.\(check.guardName)")
                }
            }
        }
    }

    private var preview: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                let launch = draft.recipe.launch
                Text("Workflow Preview").font(.headline)
                Label(
                    launch.inputKind == .none ? "Typed inputs" : "Choose a \(launch.fileLabel) at launch",
                    systemImage: launch.inputKind == .folder ? "folder" : "doc.text"
                )
                let gates = draft.recipe.steps.filter(\.isAttorneyGate).count
                Text(gates == 0
                     ? "Attorney review after the report"
                     : "Attorney review during the workflow and after the report")
                    .foregroundStyle(.secondary)
                    .accessibilityIdentifier("customizer.review")
                Divider()
                changeSummary
                Divider()
                ForEach(draft.recipe.steps) { step in
                    HStack(alignment: .top, spacing: 8) {
                        Image(systemName: step.isAttorneyGate ? "hand.raised" : "circle")
                            .font(.caption)
                            .foregroundStyle(step.isAttorneyGate ? Color.orange : Color.secondary)
                            .padding(.top, 3)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(step.title)
                            if step.detail != step.title {
                                Text(step.detail)
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                        }
                    }
                    .padding(.leading, CGFloat(step.depth) * 14)
                }
                Divider()
                reportChecks
                Divider()
                Label("Final attorney review", systemImage: "checkmark.seal")
                Text(launch.review.blurb)
                    .font(.callout)
                    .foregroundStyle(.secondary)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(20)
        }
    }
}
