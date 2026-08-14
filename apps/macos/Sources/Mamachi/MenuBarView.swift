import AppKit
import SwiftUI

struct MenuBarView: View {
    @ObservedObject var model: AppModel
    let showOverlay: () -> Void
    let hideOverlay: () -> Void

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

            if !model.activeTasks.isEmpty {
                // One entry per agent, each controlling its own task. A single
                // agent renders exactly as before.
                let showRepository = model.activeTasks.count > 1
                ForEach(model.activeTasks) { task in
                    VStack(alignment: .leading) {
                        Text(showRepository ? repositoryName(task.repositoryId) : "Coding")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                        Text(task.objective)
                            .lineLimit(2)
                        Text(task.state.replacingOccurrences(of: "_", with: " ").capitalized)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    if task.state == "paused" || task.state == "awaiting_user" {
                        Button("Resume") { model.controlTask("resume", taskId: task.id) }
                    } else if task.state == "running" || task.state == "pause_requested" {
                        Button("Pause") { model.controlTask("pause", taskId: task.id) }
                    }
                    Button("Cancel", role: .destructive) { model.controlTask("cancel", taskId: task.id) }
                }
            } else {
                Text(model.daemonConnected ? "Coder idle" : "Starting daemon…")
                    .foregroundStyle(.secondary)
            }

            Divider()

            Button {
                model.chooseWorkspace()
            } label: {
                Label(URL(filePath: model.workspace).lastPathComponent, systemImage: "folder")
            }

            // Each registered repository gets its own agent lane, so this is how
            // one concurrent agent becomes several.
            Button {
                model.addWorkspaces()
            } label: {
                Label("Add Repositories…", systemImage: "folder.badge.plus")
            }

            // A worktree is a second lane for the *same* repository.
            Button {
                model.promptForWorktree()
            } label: {
                Label("Add Worktree…", systemImage: "arrow.triangle.branch")
            }

            if model.workspaces.count > 1 {
                Menu("Repositories (\(model.workspaces.count))") {
                    ForEach(model.workspaces, id: \.self) { path in
                        let busy = model.activeTasks.contains { $0.repositoryId == path }
                        Button {
                            if !busy { model.forgetWorkspace(path) }
                        } label: {
                            Label(
                                repositoryName(path) + (busy ? " — agent running" : " — remove"),
                                systemImage: busy ? "hammer.fill" : "minus.circle"
                            )
                        }
                        .disabled(busy)
                    }
                }
            }

            Button(action: model.openSettings) {
                Label("Settings…", systemImage: "gear")
            }

            Divider()

            Button("Quit Mamachi", action: model.quitApplication)
                .keyboardShortcut("q")
        }
    }

    /// Last path component of a repository path, for telling agents apart.
    private func repositoryName(_ path: String) -> String {
        let trimmed = path.hasSuffix("/") ? String(path.dropLast()) : path
        return trimmed.split(separator: "/").last.map(String.init) ?? trimmed
    }
}
