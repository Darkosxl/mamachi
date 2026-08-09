import AppKit
import SwiftUI

struct MenuBarView: View {
    @ObservedObject var model: AppModel
    let showOverlay: () -> Void
    let hideOverlay: () -> Void

    private var repositoryMenuLabel: String {
        let name = URL(filePath: model.workspace).lastPathComponent
        let others = max(0, model.workspaces.count - 1)
        return others > 0 ? "\(name) +\(others)" : name
    }

    var body: some View {
        Group {
            Label(model.menuBarStatusText, systemImage: model.menuBarSystemImage)
                .foregroundStyle(.secondary)

            Divider()

            Button {
                showOverlay()
                model.toggleEngagement()
            } label: {
                Label(model.isEngaged ? "Sleep microphone" : "Talk to Mamachi", systemImage: model.isEngaged ? "mic.slash" : "mic")
            }
            .keyboardShortcut(.space, modifiers: [.option])

            Button {
                model.setInteractionMode(.text)
                model.drawerExpanded = true
                showOverlay()
            } label: {
                Label("Open Silent Chat", systemImage: "text.bubble")
            }

            if model.pendingBrief != nil {
                Button {
                    showOverlay()
                    model.toggleEngagement()
                } label: {
                    Label("Listen to Waiting Update", systemImage: "bell.badge")
                }
            }

            Button("Open Mamachi", action: showOverlay)
            Button("Hide Indicator", action: hideOverlay)

            Divider()

            if let task = model.activeTask {
                VStack(alignment: .leading) {
                    Text("Coding")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    Text(task.objective)
                        .lineLimit(2)
                    Text(task.state.replacingOccurrences(of: "_", with: " ").capitalized)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                if task.state == "paused" || task.state == "awaiting_user" {
                    Button("Resume Coding") { model.controlActiveTask("resume") }
                } else if task.state == "running" || task.state == "pause_requested" {
                    Button("Pause Coding") { model.controlActiveTask("pause") }
                }
                Button("Cancel Coding", role: .destructive) { model.controlActiveTask("cancel") }
            } else {
                Text(model.daemonConnected ? "Coder idle" : "Starting daemon…")
                    .foregroundStyle(.secondary)
            }

            Divider()

            Menu {
                ForEach(model.workspaces, id: \.self) { path in
                    Button {
                        model.selectWorkspace(path)
                    } label: {
                        Label(
                            URL(filePath: path).lastPathComponent,
                            systemImage: path == model.workspace ? "checkmark.circle.fill" : "folder"
                        )
                    }
                }
                Divider()
                Button("Add Repository…") { model.chooseWorkspace() }
                if model.workspaces.count > 1 {
                    Button("Remove \(URL(filePath: model.workspace).lastPathComponent)", role: .destructive) {
                        model.removeWorkspace(model.workspace)
                    }
                }
            } label: {
                Label(repositoryMenuLabel, systemImage: "folder")
            }

            Button(action: model.openSettings) {
                Label("Settings…", systemImage: "gear")
            }

            Divider()

            Button("Quit Mamachi", action: model.quitApplication)
                .keyboardShortcut("q")
        }
    }
}
