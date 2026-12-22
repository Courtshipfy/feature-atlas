package featureatlas;

import com.google.gson.Gson;
import com.intellij.ide.plugins.PluginManagerCore;
import com.intellij.openapi.Disposable;
import com.intellij.openapi.application.WriteIntentReadAction;
import com.intellij.openapi.editor.Editor;
import com.intellij.openapi.editor.EditorFactory;
import com.intellij.openapi.editor.event.CaretEvent;
import com.intellij.openapi.editor.event.CaretListener;
import com.intellij.openapi.extensions.PluginId;
import com.intellij.openapi.fileEditor.*;
import com.intellij.openapi.project.Project;
import com.intellij.openapi.vfs.LocalFileSystem;
import com.intellij.openapi.wm.ToolWindow;
import com.intellij.openapi.wm.ToolWindowFactory;
import com.intellij.ui.content.ContentFactory;

import javax.swing.*;
import java.io.*;
import java.nio.file.*;
import java.util.concurrent.*;
import static java.nio.charset.StandardCharsets.UTF_8;

public final class AtlasToolWindow implements ToolWindowFactory {
    private static final String PLUGIN_ID = "io.github.courtshipfy.featureatlas";
    private static final Path MODULES = Path.of(".feature-atlas", "modules");

    // Nearest project root (base or ancestor) holding .feature-atlas/modules; null when none exists yet.
    static Path findRoot(Project project) {
        String base = project.getBasePath();
        if (base == null) return null;
        for (Path p = Path.of(base).toAbsolutePath().normalize(); p != null; p = p.getParent()) {
            if (Files.isDirectory(p.resolve(MODULES))) return p;
        }
        return null;
    }

    @Override public void createToolWindowContent(Project project, ToolWindow window) {
        var session = new Session(project);
        var content = ContentFactory.getInstance().createContent(session.view, "", false);
        content.setDisposer(session);
        window.getContentManager().addContent(content);
        session.start();
    }

    private static final class Session implements Disposable {
        final Project project;
        final GuideView view;
        volatile Path root;
        volatile Process worker;
        volatile boolean closed;
        volatile int generation;
        final ExecutorService reader = Executors.newSingleThreadExecutor(r -> {
            Thread t = new Thread(r, "Feature Atlas index");
            t.setDaemon(true);
            return t;
        });
        final Timer caretTimer = new Timer(110, event -> follow());
        volatile String currentModule;
        String pendingModule;
        String manualFile;

        Session(Project project) {
            this.project = project;
            view = new GuideView(this::jump, this::refresh, this::follow, this::selectModule);
            caretTimer.setRepeats(false);
        }

        void start() {
            EditorFactory.getInstance().getEventMulticaster().addCaretListener(new CaretListener() {
                @Override public void caretPositionChanged(CaretEvent event) {
                    if (!closed && event.getEditor().getProject() == project) caretTimer.restart();
                }
            }, this);
            project.getMessageBus().connect(this).subscribe(FileEditorManagerListener.FILE_EDITOR_MANAGER,
                new FileEditorManagerListener() {
                    @Override public void selectionChanged(FileEditorManagerEvent event) {
                        if (!closed) caretTimer.restart();
                    }
                });
            reader.execute(() -> read(generation));
        }

        void follow() {
            Path r = root;
            if (closed || r == null || project.isDisposed() || !view.follow.isSelected()) return;
            // Triggered from Swing timers and message callbacks; document access needs a write-intent read lock.
            WriteIntentReadAction.run(() -> {
                Editor editor = FileEditorManager.getInstance(project).getSelectedTextEditor();
                if (editor == null) return;
                var manager = FileDocumentManager.getInstance();
                var file = manager.getFile(editor.getDocument());
                if (file == null || !file.isInLocalFileSystem() || !file.toNioPath().startsWith(r)) return;
                String rel = r.relativize(file.toNioPath()).toString().replace('\\','/');
                maybeSwitchModule(rel);
                if (manager.isDocumentUnsaved(editor.getDocument())) {
                    view.notice("Unsaved changes — save to update the context.");
                    return;
                }
                view.followLine(rel, editor.getCaretModel().getLogicalPosition().line + 1);
            });
        }

        void selectModule(String id) {
            if (closed || id == null || id.equals(currentModule)) return;
            manualFile = currentFile();
            pendingModule = id;
            send("{\"select\":\"" + id + "\"}");
        }

        void maybeSwitchModule(String rel) {
            if (manualFile != null) {
                if (!manualFile.equals(rel)) manualFile = null; // New file resumes automatic following.
                else return; // Keep a manual choice stable while staying in the same file.
            }
            String target = moduleFor(rel);
            if (target == null || target.equals(currentModule) || target.equals(pendingModule)) return;
            pendingModule = target;
            send("{\"select\":\"" + target + "\"}");
        }

        String moduleFor(String rel) {
            String component = rel;
            int dot = component.lastIndexOf('.');
            if (dot > 0) component = component.substring(0, dot);
            return view.moduleForComponent(component);
        }

        String currentFile() {
            Path r = root;
            if (r == null) return null;
            String[] result = new String[1];
            WriteIntentReadAction.run(() -> {
                Editor editor = FileEditorManager.getInstance(project).getSelectedTextEditor();
                if (editor == null) return;
                var file = FileDocumentManager.getInstance().getFile(editor.getDocument());
                if (file == null || !file.isInLocalFileSystem() || !file.toNioPath().startsWith(r)) return;
                result[0] = r.relativize(file.toNioPath()).toString().replace('\\','/');
            });
            return result[0];
        }

        private synchronized boolean send(String line) {
            Process p = worker;
            if (p == null || !p.isAlive()) return false;
            try {
                p.getOutputStream().write((line + "\n").getBytes(UTF_8));
                p.getOutputStream().flush();
                return true;
            } catch (IOException e) { return false; }
        }

        void jump(GuideView.At at) {
            Path r = root;
            if (r == null || project.isDisposed()) return;
            Path path = r.resolve(at.path).normalize();
            if (!path.startsWith(r)) return;
            // Triggered by a Swing click; document reads and navigation need a write-intent read lock.
            WriteIntentReadAction.run(() -> {
                var file = LocalFileSystem.getInstance().findFileByNioFile(path);
                var doc = file == null ? null : FileDocumentManager.getInstance().getDocument(file);
                int line = at.line - 1;
                if (doc == null || line < 0 || line >= doc.getLineCount() ||
                    !doc.getCharsSequence().subSequence(doc.getLineStartOffset(line),doc.getLineEndOffset(line))
                        .toString().trim().equals(at.text)) {
                    view.notice("Position changed — save and sync the file, then refresh.");
                    return;
                }
                new OpenFileDescriptor(project, file, line, 0).navigate(true);
            });
        }

        void refresh() {
            if (closed) return;
            int g = ++generation;
            Process p = worker;
            worker = null;
            if (p != null) p.destroy();
            reader.execute(() -> read(g));
        }

        void display(Runnable task) {
            SwingUtilities.invokeLater(() -> { if (!closed && !project.isDisposed()) task.run(); });
        }

        void read(int g) {
            if (closed || g != generation) return;
            Path r = findRoot(project);
            root = r;
            if (r == null) {
                display(() -> view.notice("No modules yet. Add <project>/.feature-atlas/modules/<id>.json, then click Refresh."));
                return;
            }
            Process p = null;
            try {
                var plugin = PluginManagerCore.getPlugin(PluginId.getId(PLUGIN_ID));
                if (plugin == null) throw new IOException("Plugin installation path not found");
                Path install = plugin.getPluginPath();
                String node = System.getenv().getOrDefault("FEATURE_ATLAS_NODE",
                    System.getenv().getOrDefault("ProgramFiles", "C:\\Program Files") + "\\nodejs\\node.exe");
                p = new ProcessBuilder(node,install.resolve("engine/worker.mjs").toString(),r.toString())
                    .directory(install.toFile()).redirectErrorStream(true).start();
                if (closed || g != generation) { p.destroy(); return; }
                worker = p;
                String resume = currentModule;
                if (resume != null) send("{\"select\":\"" + resume + "\"}");
                Gson gson = new Gson();
                try (var stream = p.inputReader(UTF_8)) {
                    String line;
                    while (!closed && g == generation && (line = stream.readLine()) != null) {
                        if (!line.startsWith("{")) throw new IOException(line);
                        var model = gson.fromJson(line,GuideView.Model.class);
                        display(() -> {
                            if (g != generation) return;
                            if (model.moduleId != null) {
                                currentModule = model.moduleId;
                                if (model.moduleId.equals(pendingModule)) pendingModule = null;
                            }
                            if (model.error != null) view.showError(model);
                            else { view.load(model); follow(); }
                        });
                    }
                }
                if (g == generation) display(() -> view.notice("Index stopped — click Refresh to restart."));
            } catch (Exception e) {
                if (g == generation) display(() -> view.notice("Check Node.js (>= 22.16) and the plugin install · " + e.getMessage()));
            } finally {
                if (p != null) p.destroy();
                if (worker == p) worker = null;
            }
        }

        @Override public void dispose() {
            closed = true;
            generation++;
            caretTimer.stop();
            Process p = worker;
            if (p != null) p.destroy();
            reader.shutdownNow();
        }
    }
}
