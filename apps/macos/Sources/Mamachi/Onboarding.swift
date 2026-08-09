import AppKit
import ApplicationServices
import AVFoundation
import Foundation
import SwiftUI
import UserNotifications

enum OnboardingStep: Int, CaseIterable {
    case microphone
    case notifications
    case accessibility
    case vscode
    case realtimeCredential
    case codingAgent

    var title: String {
        switch self {
        case .microphone: "Microphone"
        case .notifications: "Notifications"
        case .accessibility: "Accessibility"
        case .vscode: "VS Code integration"
        case .realtimeCredential: "OpenAI Realtime"
        case .codingAgent: "Coding agent"
        }
    }
}

@MainActor
final class OnboardingModel: ObservableObject {
    static let completionDefaultsKey = "onboardingCompletedVersion"
    static let currentVersion = 2

    @Published var step: OnboardingStep
    @Published var statusMessage = ""
    @Published var realtimeKey = ""
    @Published var elevenLabsKey = ""
    @Published var xaiKey = ""
    @Published var selectedVoiceEngine: VoiceEngine
    @Published var codingCredential = ""
    @Published var codingProvider: CodingProvider = .anthropic
    @Published var selectedBackend: CodingAgentBackend
    @Published private(set) var isWorking = false
    @Published private(set) var vscodeInstalled = false
    @Published private(set) var vscodeExtensionInstalled = false

    private let appModel: AppModel
    private let keychain: KeychainStore
    private let onComplete: () -> Void

    init(appModel: AppModel, keychain: KeychainStore = KeychainStore(), onComplete: @escaping () -> Void) {
        let previousVersion = UserDefaults.standard.integer(forKey: Self.completionDefaultsKey)
        step = previousVersion >= 1 ? .codingAgent : .microphone
        selectedVoiceEngine = appModel.voiceEngine
        selectedBackend = appModel.codingAgentBackend
        self.appModel = appModel
        self.keychain = keychain
        self.onComplete = onComplete
        refreshVSCodeStatus()
        Task { await appModel.refreshCodingAgentStatuses() }
    }

    static var isComplete: Bool {
        UserDefaults.standard.integer(forKey: completionDefaultsKey) >= currentVersion
    }

    var progress: Double {
        Double(step.rawValue + 1) / Double(OnboardingStep.allCases.count)
    }

    func requestMicrophone() {
        isWorking = true
        Task {
            let granted = await AVCaptureDevice.requestAccess(for: .audio)
            statusMessage = granted ? "Microphone access granted." : "Microphone access was not granted. You can enable it later in System Settings."
            isWorking = false
            advance()
        }
    }

    func requestNotifications() {
        isWorking = true
        Task {
            do {
                let granted = try await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound])
                statusMessage = granted ? "Notifications enabled." : "Notifications were not enabled."
            } catch {
                statusMessage = "Notification permission could not be requested: \(error.localizedDescription)"
            }
            isWorking = false
            advance()
        }
    }

    func promptForAccessibility() {
        let options = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
        _ = AXIsProcessTrustedWithOptions(options)
    }

    func openAccessibilitySettings() {
        guard let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility") else { return }
        NSWorkspace.shared.open(url)
    }

    /// Fn conflict hint for the accessibility step; nil when the wake key is
    /// not Fn or the Globe key is already set to Do Nothing.
    func globeKeyConflictHint() -> String? {
        appModel.activationKey == .fn ? GlobeKeyUsage.conflictHint() : nil
    }

    func refreshVSCodeStatus() {
        vscodeInstalled = NSWorkspace.shared.urlForApplication(withBundleIdentifier: "com.microsoft.VSCode") != nil
        let extensions = FileManager.default.homeDirectoryForCurrentUser.appending(path: ".vscode/extensions")
        let names = (try? FileManager.default.contentsOfDirectory(atPath: extensions.path)) ?? []
        vscodeExtensionInstalled = names.contains { $0 == "mamachi.mamachi-vscode" || $0.hasPrefix("mamachi.mamachi-vscode-") }
    }

    func openVSCode() {
        guard let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: "com.microsoft.VSCode") else { return }
        NSWorkspace.shared.openApplication(at: url, configuration: .init())
    }

    func installBundledVSCodeExtension() {
        do {
            guard let resources = Bundle.main.resourceURL else {
                throw OnboardingError.bundledExtensionMissing
            }
            let source = resources.appending(path: "vscode-extension", directoryHint: .isDirectory)
            guard FileManager.default.fileExists(atPath: source.appending(path: "package.json").path) else {
                throw OnboardingError.bundledExtensionMissing
            }
            let extensions = FileManager.default.homeDirectoryForCurrentUser
                .appending(path: ".vscode/extensions", directoryHint: .isDirectory)
            try FileManager.default.createDirectory(at: extensions, withIntermediateDirectories: true)
            for name in try FileManager.default.contentsOfDirectory(atPath: extensions.path)
            where name == "mamachi.mamachi-vscode" || name.hasPrefix("mamachi.mamachi-vscode-") {
                try FileManager.default.removeItem(at: extensions.appending(path: name, directoryHint: .isDirectory))
            }
            let manifestData = try Data(contentsOf: source.appending(path: "package.json"))
            let manifest = try JSONSerialization.jsonObject(with: manifestData) as? [String: Any]
            let version = manifest?["version"] as? String ?? "0.1.0"
            let destination = extensions.appending(
                path: "mamachi.mamachi-vscode-\(version)",
                directoryHint: .isDirectory
            )
            try FileManager.default.copyItem(at: source, to: destination)
            refreshVSCodeStatus()
            statusMessage = "Mamachi’s VS Code extension was installed. Reload VS Code if it is already open."
        } catch {
            statusMessage = error.localizedDescription
        }
    }

    /// Whether the voice-credential step can complete. Each engine needs only its
    /// own provider's key: OpenAI for realtime, OpenAI + ElevenLabs for the cascade,
    /// xAI for Grok — which does not use an OpenAI key at all.
    var canSaveRealtimeCredential: Bool {
        if selectedVoiceEngine == .grok {
            return !xaiKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        }
        guard !realtimeKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return false }
        guard selectedVoiceEngine == .cascade else { return true }
        return !elevenLabsKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    func saveRealtimeCredential() {
        if selectedVoiceEngine == .grok {
            let xaiValue = xaiKey.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !xaiValue.isEmpty else { return }
            appModel.saveXaiKey(xaiValue)
            guard appModel.hasXaiKey else {
                statusMessage = appModel.errorMessage ?? "The xAI key could not be saved."
                return
            }
            appModel.setVoiceEngine(selectedVoiceEngine)
            xaiKey = ""
            advance()
            return
        }
        let value = realtimeKey.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !value.isEmpty else { return }
        let elevenLabsValue = elevenLabsKey.trimmingCharacters(in: .whitespacesAndNewlines)
        if selectedVoiceEngine == .cascade && elevenLabsValue.isEmpty { return }
        do {
            try keychain.saveAPIKey(value)
            appModel.hasAPIKey = true
            if selectedVoiceEngine == .cascade {
                appModel.saveElevenLabsKey(elevenLabsValue)
                guard appModel.hasElevenLabsKey else {
                    statusMessage = appModel.errorMessage ?? "The ElevenLabs key could not be saved."
                    return
                }
            }
            appModel.setVoiceEngine(selectedVoiceEngine)
            realtimeKey = ""
            elevenLabsKey = ""
            advance()
        } catch {
            statusMessage = error.localizedDescription
        }
    }

    var selectedCodingAgentStatus: CodingAgentStatus {
        appModel.codingAgentStatuses.first(where: { $0.backend == selectedBackend })
            ?? .unavailable(selectedBackend)
    }

    func refreshCodingAgentStatus() {
        Task { await appModel.refreshCodingAgentStatuses() }
    }

    func openCodingAgentSetup() {
        appModel.openCodingAgentSetup(selectedBackend)
        statusMessage = "Setup opened in Terminal. Mamachi will detect the login automatically."
    }

    func finishCodingAgentSetup() {
        guard selectedCodingAgentStatus.ready else {
            statusMessage = "Finish setup for \(selectedBackend.label) before continuing."
            return
        }
        appModel.selectCodingBackend(selectedBackend)
        advance()
    }

    func saveCodingProviderCredential() {
        let value = codingCredential.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !value.isEmpty else { return }
        guard appModel.saveCodingProviderCredential(value, for: codingProvider) else {
            statusMessage = appModel.errorMessage ?? "The provider credential could not be saved."
            return
        }
        codingCredential = ""
        selectedBackend = .omp
        appModel.selectCodingBackend(.omp)
        statusMessage = "\(codingProvider.label) credential saved in Keychain."
        advance()
    }

    func advance() {
        statusMessage = ""
        guard let next = OnboardingStep(rawValue: step.rawValue + 1) else {
            UserDefaults.standard.set(Self.currentVersion, forKey: Self.completionDefaultsKey)
            onComplete()
            return
        }
        step = next
        if next == .vscode { refreshVSCodeStatus() }
    }
}

enum OnboardingError: LocalizedError {
    case bundledExtensionMissing

    var errorDescription: String? {
        "The bundled Mamachi VS Code extension is missing. Reinstall Mamachi and try again."
    }
}

struct OnboardingView: View {
    @ObservedObject var onboarding: OnboardingModel
    @State private var globeKeyConflict: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 20) {
            VStack(alignment: .leading, spacing: 8) {
                Text("Set up Mamachi").font(.largeTitle.bold())
                Text("Step \(onboarding.step.rawValue + 1) of \(OnboardingStep.allCases.count): \(onboarding.step.title)")
                    .foregroundStyle(.secondary)
                ProgressView(value: onboarding.progress)
            }

            Group {
                switch onboarding.step {
                case .microphone: microphoneStep
                case .notifications: notificationStep
                case .accessibility: accessibilityStep
                case .vscode: vscodeStep
                case .realtimeCredential: realtimeStep
                case .codingAgent: codingStep
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)

            if !onboarding.statusMessage.isEmpty {
                Text(onboarding.statusMessage).font(.callout).foregroundStyle(.secondary)
            }
        }
        .padding(28)
        .frame(width: 620, height: 620)
    }

    private var microphoneStep: some View {
        setupStep(
            icon: "mic.fill",
            explanation: "Mamachi captures audio only while voice mode is active. Audio is streamed for the live session and is never included in diagnostics.",
            primaryTitle: "Request Microphone Access",
            primaryAction: onboarding.requestMicrophone
        )
    }

    private var notificationStep: some View {
        setupStep(
            icon: "bell.badge.fill",
            explanation: "Notifications can tell you when a task needs input or finishes while the overlay is hidden.",
            primaryTitle: "Request Notification Access",
            primaryAction: onboarding.requestNotifications
        )
    }

    private var accessibilityStep: some View {
        VStack(alignment: .leading, spacing: 16) {
            Label("Wake key & shortcut access", systemImage: "accessibility")
                .font(.title2.bold())
            Text("Accessibility permission lets Mamachi respond to its wake key — double-tap for hands-free voice, hold for push-to-talk. Mamachi watches only its wake key's press timing; it never reads what you type. Without this permission, only the ⌥Space shortcut works.")
            if let hint = globeKeyConflict {
                HStack(alignment: .top, spacing: 8) {
                    Label(hint, systemImage: "exclamationmark.triangle")
                        .font(.callout)
                        .foregroundStyle(.orange)
                    Spacer()
                    Button("Open Keyboard Settings") { GlobeKeyUsage.openKeyboardSettings() }
                        .help("Opens the macOS Keyboard settings pane")
                }
            }
            HStack {
                Button("Show macOS Prompt") { onboarding.promptForAccessibility() }
                Button("Open System Settings") { onboarding.openAccessibilitySettings() }
                Spacer()
                Button("Continue") { onboarding.advance() }.buttonStyle(.borderedProminent)
            }
        }
        .onAppear { globeKeyConflict = onboarding.globeKeyConflictHint() }
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in
            globeKeyConflict = onboarding.globeKeyConflictHint()
        }
    }

    private var vscodeStep: some View {
        VStack(alignment: .leading, spacing: 16) {
            Label("Editor integration status", systemImage: "chevron.left.forwardslash.chevron.right")
                .font(.title2.bold())
            statusRow("Visual Studio Code", ready: onboarding.vscodeInstalled)
            statusRow("Mamachi VS Code extension", ready: onboarding.vscodeExtensionInstalled)
            Text("The extension provides editor context only when you explicitly capture it. Mamachi does not silently read source or terminal content.")
                .font(.callout).foregroundStyle(.secondary)
            HStack {
                Button("Refresh") { onboarding.refreshVSCodeStatus() }
                if onboarding.vscodeInstalled { Button("Open VS Code") { onboarding.openVSCode() } }
                if onboarding.vscodeInstalled && !onboarding.vscodeExtensionInstalled {
                    Button("Install Mamachi Extension") { onboarding.installBundledVSCodeExtension() }
                }
                Spacer()
                Button("Continue") { onboarding.advance() }.buttonStyle(.borderedProminent)
            }
        }
    }

    private var realtimeStep: some View {
        VStack(alignment: .leading, spacing: 16) {
            Label("Voice engine and keys", systemImage: "waveform.badge.mic")
                .font(.title2.bold())
            Picker("Voice engine", selection: $onboarding.selectedVoiceEngine) {
                ForEach(VoiceEngine.allCases) { engine in
                    Text(engine.label).tag(engine)
                }
            }
            Text(onboarding.selectedVoiceEngine.detail)
                .font(.caption)
                .foregroundStyle(.secondary)
            Text(onboarding.selectedVoiceEngine == .grok
                ? "Grok needs an xAI key only. Keys are saved solely in your macOS Keychain and sent directly to each provider."
                : "The OpenAI and cascaded engines need an OpenAI key. Keys are saved solely in your macOS Keychain and sent directly to each provider.")
            if onboarding.selectedVoiceEngine == .grok {
                SecureField("xAI API key", text: $onboarding.xaiKey)
                    .textContentType(.password)
            } else {
                SecureField("OpenAI API key", text: $onboarding.realtimeKey)
                    .textContentType(.password)
                if onboarding.selectedVoiceEngine == .cascade {
                    SecureField("ElevenLabs API key", text: $onboarding.elevenLabsKey)
                        .textContentType(.password)
                }
            }
            HStack {
                Spacer()
                Button("Save in Keychain") { onboarding.saveRealtimeCredential() }
                    .disabled(!onboarding.canSaveRealtimeCredential)
                    .buttonStyle(.borderedProminent)
            }
        }
    }

    private var codingStep: some View {
        VStack(alignment: .leading, spacing: 14) {
            Label("Choose the coding agent you already use", systemImage: "terminal.fill")
                .font(.title2.bold())
            Text("Mamachi needs one installed, logged-in coding agent. It will not silently fall back to a different account.")
                .font(.callout)
                .foregroundStyle(.secondary)
            Picker("Coding agent", selection: $onboarding.selectedBackend) {
                ForEach(CodingAgentBackend.allCases) { backend in
                    Text(backend.label).tag(backend)
                }
            }
            .pickerStyle(.segmented)

            let status = onboarding.selectedCodingAgentStatus
            HStack(alignment: .top, spacing: 10) {
                Image(systemName: status.ready ? "checkmark.circle.fill" : "exclamationmark.circle.fill")
                    .foregroundStyle(status.ready ? .green : .orange)
                VStack(alignment: .leading, spacing: 3) {
                    Text(status.ready ? "\(status.backend.label) is ready" : "Setup required").fontWeight(.semibold)
                    Text(status.detail).font(.caption).foregroundStyle(.secondary)
                }
            }

            if onboarding.selectedBackend == .omp && !status.ready {
                DisclosureGroup("Use a provider API key instead") {
                    Picker("Provider", selection: $onboarding.codingProvider) {
                        ForEach(CodingProvider.allCases) { provider in Text(provider.label).tag(provider) }
                    }
                    SecureField("Optional provider API key", text: $onboarding.codingCredential)
                        .textContentType(.password)
                }
            }

            HStack {
                Button("Refresh") { onboarding.refreshCodingAgentStatus() }
                    .accessibilityLabel("Refresh coding agent status")
                if !status.ready {
                    Button(status.executablePath == nil ? "Install and Log In" : "Log In") {
                        onboarding.openCodingAgentSetup()
                    }
                        .accessibilityLabel(status.executablePath == nil ? "Install and Log In" : "Log In")
                }
                Spacer()
                if onboarding.selectedBackend == .omp && !status.ready {
                    Button("Use API Key and Finish") { onboarding.saveCodingProviderCredential() }
                        .accessibilityLabel("Use API Key and Finish")
                        .disabled(onboarding.codingCredential.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                        .buttonStyle(.borderedProminent)
                } else {
                    Button("Use \(onboarding.selectedBackend.label) and Finish") {
                        onboarding.finishCodingAgentSetup()
                    }
                    .accessibilityLabel("Use \(onboarding.selectedBackend.label) and Finish")
                    .disabled(!status.ready)
                    .buttonStyle(.borderedProminent)
                }
            }
        }
    }

    private func setupStep(icon: String, explanation: String, primaryTitle: String, primaryAction: @escaping () -> Void) -> some View {
        VStack(alignment: .leading, spacing: 16) {
            Label(onboarding.step.title, systemImage: icon).font(.title2.bold())
            Text(explanation)
            HStack {
                Button("Not Now") { onboarding.advance() }
                Spacer()
                Button(primaryTitle, action: primaryAction)
                    .disabled(onboarding.isWorking)
                    .buttonStyle(.borderedProminent)
            }
        }
    }

    private func statusRow(_ label: String, ready: Bool) -> some View {
        HStack {
            Image(systemName: ready ? "checkmark.circle.fill" : "minus.circle")
                .foregroundStyle(ready ? .green : .secondary)
            Text(label)
            Spacer()
            Text(ready ? "Detected" : "Not detected").foregroundStyle(.secondary)
        }
    }
}
