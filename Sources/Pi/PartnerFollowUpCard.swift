import SwiftUI

struct PartnerFollowUpDraft {
    var text = ""
    var attempt: Attempt?

    struct Attempt {
        let requestID: UUID
        let text: String
        let stage: String
    }

    func nextAttempt(stage: String) -> Attempt {
        if let attempt, attempt.text == text, attempt.stage == stage { return attempt }
        return Attempt(requestID: UUID(), text: text, stage: stage)
    }

    var parsedTopicCount: Int {
        text.split(whereSeparator: \.isNewline).map { line in
            line.replacingOccurrences(of: #"^\s*(?:[-*•]|\d+[.)])\s+"#, with: "", options: .regularExpression)
                .trimmingCharacters(in: .whitespaces)
        }.filter { !$0.isEmpty }.count
    }

    var hasValidTopics: Bool {
        let topics = text.split(whereSeparator: \.isNewline).map { line in
            line.replacingOccurrences(of: #"^\s*(?:[-*•]|\d+[.)])\s+"#, with: "", options: .regularExpression)
                .trimmingCharacters(in: .whitespaces)
        }.filter { !$0.isEmpty }
        return (1...5).contains(topics.count) && topics.allSatisfy { $0.utf16.count <= 600 && !$0.contains("\0") }
    }
}

struct PartnerFollowUpCard: View {
    @Binding var draft: PartnerFollowUpDraft
    let stage: String
    let isSearching: Bool
    let canSubmit: Bool
    let result: PiRunner.FollowUpResult?
    let onSubmit: (PartnerFollowUpDraft.Attempt) -> Void

    private var canRetry: Bool {
        guard let attempt = draft.attempt else { return false }
        return attempt.stage == stage && attempt.text == draft.text && result?.requestID == attempt.requestID && result?.error != nil
    }

    var body: some View {
        GroupBox {
            VStack(alignment: .leading, spacing: 10) {
                HStack(alignment: .firstTextBaseline) {
                    Text("Missed something? Tell your associate what to go find.")
                        .font(.headline)
                    Spacer()
                    let count = draft.parsedTopicCount
                    if count > 0 {
                        Text("\(count)/5 topic\(count == 1 ? "" : "s")")
                            .font(.caption.weight(.medium))
                            .foregroundStyle(count > 5 ? .red : .secondary)
                    }
                }
                Text("Enter one to five topics, one per line (e.g., change-of-control consents, liability cap carve-outs, subprocessor notice windows).")
                    .font(.callout)
                    .foregroundStyle(.secondary)
                TextEditor(text: $draft.text)
                    .frame(minHeight: 76, maxHeight: 120)
                    .padding(4)
                    .background(Color(nsColor: .textBackgroundColor))
                    .clipShape(RoundedRectangle(cornerRadius: 6))
                    .overlay(RoundedRectangle(cornerRadius: 6).strokeBorder(.quaternary))
                    .disabled(isSearching)
                    .accessibilityLabel("Partner follow-up topics")
                    .accessibilityIdentifier("follow-up.topics")
                HStack(spacing: 12) {
                    Button(canRetry ? "Retry follow-up" : "Run follow-up") {
                        let attempt = draft.nextAttempt(stage: stage)
                        draft.attempt = attempt
                        onSubmit(attempt)
                    }
                    .buttonStyle(.borderedProminent)
                    .disabled(!canSubmit || !draft.hasValidTopics)
                    .accessibilityIdentifier("follow-up.run")
                    if isSearching {
                        ProgressView().controlSize(.small)
                        Text("Searching the source record…").foregroundStyle(.secondary)
                    }
                }
                if let result {
                    if let error = result.error {
                        Text(error).foregroundStyle(.red).textSelection(.enabled)
                    } else if let version = result.version {
                        Text(result.historical ? "This request was saved to earlier report v\(version)." : "Follow-up saved to report v\(version).")
                            .foregroundStyle(.secondary)
                    }
                }
            }
            .padding(8)
        }
        .onAppear(perform: clearCompletedDraft)
        .onChange(of: result?.version) { _, _ in clearCompletedDraft() }
    }

    private func clearCompletedDraft() {
        guard let result, result.version != nil, let attempt = draft.attempt,
              result.requestID == attempt.requestID, draft.text == attempt.text else { return }
        draft = PartnerFollowUpDraft()
    }
}
