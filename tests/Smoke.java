package featureatlas;

import javax.imageio.ImageIO;
import javax.swing.*;
import javax.swing.tree.DefaultMutableTreeNode;
import javax.swing.tree.TreePath;
import java.awt.*;
import java.awt.event.InputEvent;
import java.awt.event.MouseEvent;
import java.awt.image.BufferedImage;
import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Predicate;

// Headless acceptance run against the built plugin jar and the Node worker.
// Usage: Smoke <worker.mjs> <project root> [screenshot.png]
public final class Smoke {
    private static final Color PANEL_BG = new Color(0xF2F4F7);
    private static final Color TEXT_FG = new Color(0x1F2937);
    private static final double SCALE = 1.5;

    public static void main(String[] args) {
        try {
            run(args);
            System.exit(0);
        } catch (Throwable t) {
            t.printStackTrace();
            System.exit(1);
        }
    }

    private static void run(String[] args) throws Exception {
        System.setProperty("java.awt.headless", "true");
        if (args.length < 2 || args.length > 3) {
            throw new IllegalArgumentException("Usage: Smoke <worker.mjs> <project root> [screenshot.png]");
        }
        Path worker = Path.of(args[0]).toAbsolutePath().normalize();
        Path root = Path.of(args[1]).toAbsolutePath().normalize();
        if (!Files.isRegularFile(worker)) throw new IllegalArgumentException("Worker not found: " + worker);
        if (!Files.isDirectory(root.resolve("src"))) throw new IllegalArgumentException("Example project not found: " + root);
        Path preview = args.length == 3 ? Path.of(args[2]).toAbsolutePath().normalize() : null;

        String line = firstFrame(worker, root);
        Map<String, Object> json = map(new Json(line).parse());
        if (json.containsKey("error") && json.get("error") != null) {
            throw new AssertionError("Worker reported an error: " + json.get("error"));
        }
        GuideView.Model model = toModel(json);

        Font uiFont = preview != null ? configureTheme() : null;

        GuideView[] holder = new GuideView[1];
        AtomicReference<GuideView.At> opened = new AtomicReference<>();
        onEdt(() -> {
            GuideView view = new GuideView(opened::set, () -> {}, () -> {}, id -> {});
            holder[0] = view;
            view.load(model);
            return null;
        });
        GuideView view = holder[0];

        checkLoaded(view);
        System.out.println("OK loaded real Cart module through worker");

        checkViews(view);
        System.out.println("OK Features, Files, State, Changes views");

        checkFieldAccess(view, opened);
        System.out.println("OK field access and Locate callback");

        checkExternalCalls(view);
        System.out.println("OK external call sites");

        checkFollowRemove(view, root);
        System.out.println("OK followLine selects Remove section");

        checkDoubleClick(view, opened);
        System.out.println("OK double-click opens matching source position");

        if (preview != null) {
            BufferedImage image = onEdt(() -> snapshot(view, uiFont));
            Path parent = preview.getParent();
            if (parent != null) Files.createDirectories(parent);
            if (!ImageIO.write(image, "png", preview.toFile())) throw new IOException("No PNG writer available");
            System.out.println("OK screenshot " + image.getWidth() + "x" + image.getHeight() + " · " + preview);
        }
    }

    private static String firstFrame(Path worker, Path root) throws Exception {
        String node = nodeCommand();
        Process process = new ProcessBuilder(node, worker.toString(), root.toString())
            .redirectErrorStream(true).start();
        ExecutorService reader = Executors.newSingleThreadExecutor(r -> {
            Thread t = new Thread(r, "feature-atlas-worker");
            t.setDaemon(true);
            return t;
        });
        try (BufferedReader out = new BufferedReader(new InputStreamReader(process.getInputStream(), StandardCharsets.UTF_8))) {
            Future<String> first = reader.submit(() -> {
                String text;
                while ((text = out.readLine()) != null) {
                    if (text.startsWith("{")) return text;
                }
                throw new IOException("Worker stopped before sending a module frame");
            });
            return first.get(30, TimeUnit.SECONDS);
        } finally {
            reader.shutdownNow();
            process.destroy();
            if (process.isAlive()) process.destroyForcibly();
        }
    }

    private static String nodeCommand() {
        String env = System.getenv("FEATURE_ATLAS_NODE");
        if (env != null && !env.isBlank()) return env;
        String programFiles = System.getenv("ProgramFiles");
        if (programFiles != null) {
            Path node = Path.of(programFiles, "nodejs", "node.exe");
            if (Files.isRegularFile(node)) return node.toString();
        }
        return "node";
    }

    private static void checkLoaded(GuideView view) throws Exception {
        onEdt(() -> {
            assertEquals("cart", view.moduleId(), "active module id");
            assertEquals(1, view.moduleBox.getItemCount(), "module selector count");
            GuideView.Module selected = (GuideView.Module) view.moduleBox.getSelectedItem();
            assertTrue(selected != null && "Shopping Cart".equals(selected.title), "first module auto-selected");
            assertEquals(2, view.groups.size(), "group count");
            assertEquals(10, view.methods.size(), "method count");
            assertEquals(4, view.fields.size(), "field count");
            assertTrue(view.methods.get("Remove").parts.size() == 4, "Remove sections parsed");
            assertTrue(view.status.getText().startsWith("Analyzed"), "status reports analysis: " + view.status.getText());
            assertTrue(view.summary.getText().contains("When does the discount apply"), "default group summary");
            assertTrue(!view.methods.get("Remove").parts.isEmpty(), "Remove parts present");
            return null;
        });
    }

    private static void checkViews(GuideView view) throws Exception {
        List<String> modeNames = onEdt(() -> {
            List<String> names = new ArrayList<>();
            for (int i = 0; i < view.mode.getItemCount(); i++) names.add(view.mode.getItemAt(i));
            return names;
        });
        assertEquals(List.of("Features", "Files", "State", "Changes"), modeNames, "view modes");
        for (int i = 0; i < 4; i++) {
            final int index = i;
            List<String> rows = onEdt(() -> {
                view.mode.setSelectedIndex(index);
                return labels(view.tree);
            });
            assertTrue(!rows.isEmpty(), "view " + i + " has rows");
            if (i == 0) {
                assertTrue(contains(rows, "Discount lifecycle"), "Features lists group");
                assertTrue(contains(rows, "Items and totals"), "Features lists second group");
                assertTrue(rows.stream().anyMatch(s -> s.startsWith("Remove")), "Features lists Remove");
            } else if (i == 1) {
                assertTrue(contains(rows, ".cpp  implementation"), "Files lists implementation");
                assertTrue(contains(rows, ".h  declarations and inline"), "Files lists declarations");
            } else if (i == 2) {
                assertTrue(rows.stream().anyMatch(s -> s.startsWith("Items")), "State lists Items");
                assertTrue(rows.stream().anyMatch(s -> s.startsWith("DiscountActive")), "State lists DiscountActive");
            } else {
                assertTrue(rows.stream().anyMatch(s -> s.startsWith("Changed in this scan")), "Changes lists changed bucket");
                assertTrue(rows.stream().anyMatch(s -> s.startsWith("Line shifts only")), "Changes lists shifted bucket");
                assertTrue(rows.stream().anyMatch(s -> s.startsWith("Removed")), "Changes lists removed bucket");
            }
        }
    }

    private static void checkFieldAccess(GuideView view, AtomicReference<GuideView.At> opened) throws Exception {
        String summary = onEdt(() -> {
            view.mode.setSelectedIndex(2);
            expandAll(view.tree);
            TreePath path = findPath(view.tree, it -> "Items".equals(it.key()) && it.target() != null);
            assertTrue(path != null, "Items node in State view");
            view.tree.setSelectionPath(path);
            assertTrue(view.go.isEnabled(), "Locate enabled for field");
            assertTrue(labels(view.context).stream().anyMatch(s -> s.startsWith("Declaration")), "field context has declaration");
            return view.summary.getText();
        });
        assertTrue(summary.startsWith("Items · std::vector<CartLine>"), "field summary shows name and type: " + summary);

        opened.set(null);
        onEdt(() -> {
            view.go.doClick();
            return null;
        });
        GuideView.At at = opened.get();
        assertTrue(at != null, "Locate button invoked open callback");
        assertEquals("src/Cart.h", at.path, "field Locate target");
        assertEquals(view.fields.get("Items").at.line, at.line, "field Locate line");
    }

    private static void checkExternalCalls(GuideView view) throws Exception {
        List<String> contextRows = onEdt(() -> {
            view.mode.setSelectedIndex(0);
            expandAll(view.tree);
            TreePath path = findPath(view.tree, it -> "Add".equals(it.key()) && it.target() != null);
            assertTrue(path != null, "Add node in Features view");
            view.tree.setSelectionPath(path);
            assertTrue(view.summary.getText().contains("Items and totals / Add"), "Add summary: " + view.summary.getText());
            return labels(view.context);
        });
        assertTrue(view.methods.get("Add").external.size() >= 1, "Add has external call sites");
        assertTrue(contextRows.contains("External call sites"), "context lists external call sites");
        assertTrue(contextRows.stream().anyMatch(s -> s.startsWith("Checkout.cpp")), "context lists Checkout.cpp");
    }

    private static void checkFollowRemove(GuideView view, Path root) throws Exception {
        List<String> lines = Files.readAllLines(root.resolve("src").resolve("Cart.cpp"), StandardCharsets.UTF_8);
        int start = -1, target = -1;
        for (int i = 0; i < lines.size(); i++) {
            if (start < 0 && lines.get(i).startsWith("bool Cart::Remove(")) start = i;
            if (start >= 0 && lines.get(i).trim().equals("RefreshDiscount();")) {
                target = i + 1;
                break;
            }
        }
        assertTrue(target > 0, "Found RefreshDiscount statement inside Remove");
        final int line = target;
        String summary = onEdt(() -> {
            view.mode.setSelectedIndex(0);
            expandAll(view.tree);
            view.followLine("src/Cart.cpp", line);
            GuideView.Item item = selectedItem(view.tree);
            assertTrue(item != null && "Remove".equals(item.key()), "selection followed to Remove");
            assertTrue(view.go.isEnabled(), "Locate enabled after follow");
            return view.summary.getText();
        });
        assertTrue(summary.contains("Re-evaluate the discount"), "summary follows Remove section: " + summary);
    }

    private static void checkDoubleClick(GuideView view, AtomicReference<GuideView.At> opened) throws Exception {
        opened.set(null);
        GuideView.At expected = onEdt(() -> {
            view.mode.setSelectedIndex(0);
            view.setSize(1040, 820);
            view.doLayout();
            expandAll(view.tree);
            layoutAll(view, 360);
            TreePath path = findPath(view.tree, it -> "Remove".equals(it.key()) && it.target() != null);
            assertTrue(path != null, "Remove method node");
            Rectangle bounds = view.tree.getPathBounds(path);
            assertTrue(bounds != null, "Remove row has bounds after layout");
            view.tree.setSelectionPath(path);
            GuideView.At at = ((GuideView.Item) ((DefaultMutableTreeNode) path.getLastPathComponent()).getUserObject()).target();
            int x = Math.max(1, bounds.x + 8);
            int y = bounds.y + Math.max(1, bounds.height / 2);
            view.tree.dispatchEvent(new MouseEvent(view.tree, MouseEvent.MOUSE_CLICKED, System.currentTimeMillis(),
                InputEvent.BUTTON1_DOWN_MASK | InputEvent.BUTTON1_MASK, x, y, 2, false, MouseEvent.BUTTON1));
            return at;
        });
        GuideView.At at = opened.get();
        assertTrue(at != null, "double-click invoked open callback");
        assertEquals(expected.path, at.path, "double-click target path");
        assertEquals(expected.line, at.line, "double-click target line");
        assertTrue(at.path.endsWith(".cpp") || at.path.endsWith(".h"), "double-click target is a source file");
    }

    private static Font configureTheme() throws Exception {
        System.setProperty("java.awt.headless", "true");
        UIManager.setLookAndFeel(UIManager.getCrossPlatformLookAndFeelClassName());
        String family = "Segoe UI";
        boolean installed = false;
        try {
            for (String name : GraphicsEnvironment.getLocalGraphicsEnvironment().getAvailableFontFamilyNames()) {
                if (name.equalsIgnoreCase(family)) {
                    installed = true;
                    break;
                }
            }
        } catch (Throwable ignored) {
        }
        if (!installed) family = Font.SANS_SERIF;
        Font font = new Font(family, Font.PLAIN, 13);
        Color bg = PANEL_BG, surface = Color.WHITE, fg = TEXT_FG, accent = new Color(0xDCE8FF);
        UIManager.put("Panel.background", bg);
        UIManager.put("Label.background", bg);
        UIManager.put("Label.foreground", fg);
        UIManager.put("Button.background", new Color(0xF8FAFC));
        UIManager.put("Button.foreground", fg);
        UIManager.put("Button.select", accent);
        UIManager.put("Button.focus", new Color(0x2563EB));
        UIManager.put("CheckBox.background", bg);
        UIManager.put("CheckBox.foreground", fg);
        UIManager.put("ComboBox.background", surface);
        UIManager.put("ComboBox.foreground", fg);
        UIManager.put("ComboBox.selectionBackground", accent);
        UIManager.put("ComboBox.selectionForeground", fg);
        UIManager.put("TextField.background", surface);
        UIManager.put("TextField.foreground", fg);
        UIManager.put("TextField.caretForeground", fg);
        UIManager.put("TextField.selectionBackground", accent);
        UIManager.put("TextArea.background", surface);
        UIManager.put("TextArea.foreground", fg);
        UIManager.put("TextArea.selectionBackground", accent);
        UIManager.put("Tree.background", surface);
        UIManager.put("Tree.textBackground", surface);
        UIManager.put("Tree.foreground", fg);
        UIManager.put("Tree.textForeground", fg);
        UIManager.put("Tree.selectionBackground", accent);
        UIManager.put("Tree.selectionForeground", fg);
        UIManager.put("Tree.selectionBorderColor", new Color(0x93C5FD));
        UIManager.put("Tree.hash", new Color(0xE5E7EB));
        UIManager.put("Viewport.background", surface);
        UIManager.put("ScrollPane.background", surface);
        UIManager.put("SplitPane.background", new Color(0xE5E7EB));
        UIManager.put("ToolTip.background", surface);
        UIManager.put("ToolTip.foreground", fg);
        for (String key : List.of("Label.font", "Button.font", "CheckBox.font", "ComboBox.font", "TextField.font",
            "TextArea.font", "Tree.font", "ToolTip.font", "List.font")) {
            UIManager.put(key, font);
        }
        return font;
    }

    private static BufferedImage snapshot(GuideView view, Font font) {
        view.mode.setSelectedIndex(0);
        if (!view.search.getText().isEmpty()) view.search.setText("");
        expandAll(view.tree);
        TreePath group = findPath(view.tree, it -> "@discount".equals(it.key()));
        assertTrue(group != null, "discount group node for preview");
        view.tree.clearSelection();
        view.tree.setSelectionPath(group);
        expandAll(view.tree);
        expandAll(view.context);
        view.tree.scrollRowToVisible(0);
        view.context.scrollRowToVisible(0);
        view.summary.setCaretPosition(0);
        if (font != null) applyFont(view, font);
        style(view);

        int width = 1120;
        view.setSize(width, 760);
        layoutAll(view, 320);
        expandAll(view.tree);
        expandAll(view.context);
        layoutAll(view, 340);

        Component top = view.getComponent(0);
        int topH = Math.max(top.getHeight(), top.getPreferredSize().height);
        int statusH = Math.max(view.status.getHeight(), view.status.getPreferredSize().height) + 2;

        int treeH = 0;
        for (int i = 0; i < view.tree.getRowCount(); i++) {
            Rectangle row = view.tree.getRowBounds(i);
            treeH += row == null ? 0 : row.height;
        }
        treeH += 10;

        FontMetrics fm = view.summary.getFontMetrics(view.summary.getFont());
        int summaryW = width - 44;
        int summaryLines = wrappedLines(view.summary.getText(), fm, summaryW);
        int summaryH = summaryLines * fm.getHeight() + 12;

        int contextH = 0;
        for (int i = 0; i < view.context.getRowCount(); i++) {
            Rectangle row = view.context.getRowBounds(i);
            contextH += row == null ? 0 : row.height;
        }
        contextH += 14;

        int divider = treeH + 8;
        int height = 12 + topH + 5 + divider + summaryH + 4 + contextH + 14 + 5 + statusH;
        view.setSize(width, height);
        view.doLayout();
        layoutAll(view, divider);
        layoutAll(view, divider);

        int imageW = (int) Math.ceil(width * SCALE);
        int imageH = (int) Math.ceil(height * SCALE);
        BufferedImage image = new BufferedImage(imageW, imageH, BufferedImage.TYPE_INT_RGB);
        Graphics2D g = image.createGraphics();
        try {
            g.setRenderingHint(RenderingHints.KEY_ANTIALIASING, RenderingHints.VALUE_ANTIALIAS_ON);
            g.setRenderingHint(RenderingHints.KEY_TEXT_ANTIALIASING, RenderingHints.VALUE_TEXT_ANTIALIAS_ON);
            g.setRenderingHint(RenderingHints.KEY_FRACTIONALMETRICS, RenderingHints.VALUE_FRACTIONALMETRICS_ON);
            g.setColor(view.getBackground());
            g.fillRect(0, 0, imageW, imageH);
            g.scale(SCALE, SCALE);
            view.paint(g);
        } finally {
            g.dispose();
        }
        int nonBackground = 0;
        int bgRgb = view.getBackground().getRGB();
        for (int y = 0; y < imageH; y += 23) {
            for (int x = 0; x < imageW; x += 23) {
                if (image.getRGB(x, y) != bgRgb) nonBackground++;
            }
        }
        assertTrue(nonBackground > 100, "Rendered preview is not blank");
        return image;
    }

    private static void style(Component c) {
        if (c instanceof JTree tree) {
            tree.setBackground(Color.WHITE);
            tree.setForeground(TEXT_FG);
        } else if (c instanceof JTextArea area) {
            area.setForeground(TEXT_FG);
        } else if (c instanceof JViewport viewport) {
            viewport.setBackground(Color.WHITE);
        } else if (c instanceof JScrollPane scroll) {
            scroll.setBackground(PANEL_BG);
        }
        if (c instanceof Container container) {
            for (Component child : container.getComponents()) style(child);
        }
    }

    private static void applyFont(Component c, Font font) {
        c.setFont(font);
        if (c instanceof Container container) {
            for (Component child : container.getComponents()) applyFont(child, font);
        }
    }

    private static void layoutAll(Component c, int divider) {
        if (c instanceof JSplitPane split) {
            int max = Math.max(60, split.getHeight() - 80);
            split.setDividerLocation(Math.max(60, Math.min(divider, max)));
        }
        if (c instanceof Container container) {
            container.doLayout();
            for (Component child : container.getComponents()) layoutAll(child, divider);
        }
    }

    private static int wrappedLines(String text, FontMetrics fm, int width) {
        int lines = 0;
        int space = fm.stringWidth(" ");
        for (String paragraph : text.split("\n", -1)) {
            int current = 0;
            int count = 1;
            for (String word : paragraph.split(" ")) {
                int w = fm.stringWidth(word);
                if (current > 0 && current + space + w > width) {
                    count++;
                    current = w;
                } else {
                    current += (current > 0 ? space : 0) + w;
                }
            }
            lines += count;
        }
        return Math.max(1, lines);
    }

    private static GuideView.Item selectedItem(JTree tree) {
        Object last = tree.getLastSelectedPathComponent();
        if (last instanceof DefaultMutableTreeNode node && node.getUserObject() instanceof GuideView.Item item) return item;
        return null;
    }

    private static TreePath findPath(JTree tree, Predicate<GuideView.Item> test) {
        DefaultMutableTreeNode root = (DefaultMutableTreeNode) tree.getModel().getRoot();
        var nodes = root.preorderEnumeration();
        while (nodes.hasMoreElements()) {
            DefaultMutableTreeNode node = (DefaultMutableTreeNode) nodes.nextElement();
            if (node.getUserObject() instanceof GuideView.Item item && test.test(item)) {
                return new TreePath(node.getPath());
            }
        }
        return null;
    }

    private static List<String> labels(JTree tree) {
        List<String> out = new ArrayList<>();
        DefaultMutableTreeNode root = (DefaultMutableTreeNode) tree.getModel().getRoot();
        var nodes = root.preorderEnumeration();
        while (nodes.hasMoreElements()) {
            DefaultMutableTreeNode node = (DefaultMutableTreeNode) nodes.nextElement();
            if (node.getUserObject() instanceof GuideView.Item item) out.add(item.title());
        }
        return out;
    }

    private static void expandAll(JTree tree) {
        for (int i = 0; i < tree.getRowCount(); i++) tree.expandRow(i);
    }

    private static boolean contains(List<String> values, String exact) {
        for (String value : values) if (value.equals(exact)) return true;
        return false;
    }

    private static void assertEquals(Object expected, Object actual, String what) {
        if (expected == null ? actual != null : !expected.equals(actual)) {
            throw new AssertionError(what + ": expected <" + expected + "> but was <" + actual + ">");
        }
    }

    private static void assertTrue(boolean condition, String what) {
        if (!condition) throw new AssertionError(what);
    }

    private static <T> T onEdt(ThrowingTask<T> task) throws Exception {
        if (SwingUtilities.isEventDispatchThread()) return task.run();
        AtomicReference<T> result = new AtomicReference<>();
        AtomicReference<Throwable> failure = new AtomicReference<>();
        SwingUtilities.invokeAndWait(() -> {
            try {
                result.set(task.run());
            } catch (Throwable t) {
                failure.set(t);
            }
        });
        Throwable t = failure.get();
        if (t instanceof Exception e) throw e;
        if (t != null) throw new RuntimeException(t);
        return result.get();
    }

    @FunctionalInterface
    private interface ThrowingTask<T> {
        T run() throws Exception;
    }

    private static GuideView.Model toModel(Map<String, Object> m) {
        GuideView.Model model = new GuideView.Model();
        model.moduleId = str(m.get("moduleId"));
        model.error = str(m.get("error"));
        model.warnings = strings(m.get("warnings"));
        model.modules = new ArrayList<>();
        for (Object o : list(m.get("modules"))) {
            Map<String, Object> mm = map(o);
            GuideView.Module module = new GuideView.Module();
            module.id = str(mm.get("id"));
            module.title = str(mm.get("title"));
            module.component = str(mm.get("component"));
            model.modules.add(module);
        }
        model.groups = new ArrayList<>();
        for (Object o : list(m.get("groups"))) {
            Map<String, Object> gm = map(o);
            GuideView.Group group = new GuideView.Group();
            group.id = str(gm.get("id"));
            group.title = str(gm.get("title"));
            group.question = str(gm.get("question"));
            group.note = str(gm.get("note"));
            group.route = strings(gm.get("route"));
            model.groups.add(group);
        }
        model.methods = new ArrayList<>();
        for (Object o : list(m.get("methods"))) {
            Map<String, Object> fm = map(o);
            GuideView.Fn fn = new GuideView.Fn();
            fn.name = str(fm.get("name"));
            fn.note = str(fm.get("note"));
            fn.group = str(fm.get("group"));
            fn.at = at(fm.get("at"));
            fn.header = at(fm.get("header"));
            fn.end = num(fm.get("end"));
            fn.stale = bool(fm.get("stale"));
            fn.override = bool(fm.get("override"));
            fn.parts = new ArrayList<>();
            for (Object po : list(fm.get("parts"))) {
                Map<String, Object> pm = map(po);
                GuideView.Part part = new GuideView.Part();
                part.title = str(pm.get("title"));
                part.group = str(pm.get("group"));
                part.at = at(pm.get("at"));
                part.end = num(pm.get("end"));
                fn.parts.add(part);
            }
            fn.delta = strings(fm.get("delta"));
            fn.calls = edges(fm.get("calls"));
            fn.refs = edges(fm.get("refs"));
            fn.state = edges(fm.get("state"));
            fn.external = ats(fm.get("external"));
            model.methods.add(fn);
        }
        model.fields = new ArrayList<>();
        for (Object o : list(m.get("fields"))) {
            Map<String, Object> fm = map(o);
            GuideView.Field field = new GuideView.Field();
            field.name = str(fm.get("name"));
            field.type = str(fm.get("type"));
            field.note = str(fm.get("note"));
            field.at = at(fm.get("at"));
            field.uses = edges(fm.get("uses"));
            model.fields.add(field);
        }
        model.types = edges(m.get("types"));
        Map<String, Object> sm = map(m.get("stats"));
        GuideView.Stats stats = new GuideView.Stats();
        stats.scanned = num(sm.get("scanned"));
        stats.parsed = num(sm.get("parsed"));
        stats.reused = num(sm.get("reused"));
        stats.changed = strings(sm.get("changed"));
        stats.shifted = strings(sm.get("shifted"));
        stats.affected = strings(sm.get("affected"));
        stats.removed = strings(sm.get("removed"));
        stats.fields = strings(sm.get("fields"));
        model.stats = stats;
        return model;
    }

    private static List<GuideView.Edge> edges(Object o) {
        List<GuideView.Edge> out = new ArrayList<>();
        for (Object eo : list(o)) {
            Map<String, Object> em = map(eo);
            GuideView.Edge edge = new GuideView.Edge();
            edge.name = str(em.get("name"));
            edge.at = at(em.get("at"));
            edge.write = bool(em.get("write"));
            out.add(edge);
        }
        return out;
    }

    private static List<GuideView.At> ats(Object o) {
        List<GuideView.At> out = new ArrayList<>();
        for (Object ao : list(o)) {
            GuideView.At at = at(ao);
            if (at != null) out.add(at);
        }
        return out;
    }

    private static GuideView.At at(Object o) {
        if (!(o instanceof Map<?, ?>)) return null;
        Map<String, Object> m = map(o);
        GuideView.At at = new GuideView.At();
        at.file = str(m.get("file"));
        at.path = str(m.get("path"));
        at.text = str(m.get("text"));
        at.line = num(m.get("line"));
        return at;
    }

    @SuppressWarnings("unchecked")
    private static Map<String, Object> map(Object o) {
        return o instanceof Map<?, ?> m ? (Map<String, Object>) m : Map.of();
    }

    @SuppressWarnings("unchecked")
    private static List<Object> list(Object o) {
        return o instanceof List<?> l ? (List<Object>) l : List.of();
    }

    private static List<String> strings(Object o) {
        List<String> out = new ArrayList<>();
        for (Object item : list(o)) if (item != null) out.add(String.valueOf(item));
        return out;
    }

    private static String str(Object o) {
        return o == null ? null : String.valueOf(o);
    }

    private static int num(Object o) {
        return o instanceof Number n ? n.intValue() : 0;
    }

    private static boolean bool(Object o) {
        return o instanceof Boolean b && b;
    }

    // Minimal JSON reader; the worker emits one JSON model per line.
    private static final class Json {
        private final String text;
        private int pos;

        Json(String text) {
            this.text = text;
        }

        Object parse() {
            Object value = value();
            skip();
            if (pos != text.length()) throw error("Trailing characters");
            return value;
        }

        private void skip() {
            while (pos < text.length() && Character.isWhitespace(text.charAt(pos))) pos++;
        }

        private Object value() {
            skip();
            if (pos >= text.length()) throw error("Unexpected end");
            char c = text.charAt(pos);
            if (c == '{') return object();
            if (c == '[') return array();
            if (c == '"') return string();
            if (text.startsWith("true", pos)) {
                pos += 4;
                return Boolean.TRUE;
            }
            if (text.startsWith("false", pos)) {
                pos += 5;
                return Boolean.FALSE;
            }
            if (text.startsWith("null", pos)) {
                pos += 4;
                return null;
            }
            return number();
        }

        private Map<String, Object> object() {
            pos++;
            Map<String, Object> out = new LinkedHashMap<>();
            skip();
            if (peek('}')) {
                pos++;
                return out;
            }
            while (true) {
                skip();
                String key = string();
                skip();
                expect(':');
                out.put(key, value());
                skip();
                if (peek(',')) {
                    pos++;
                    continue;
                }
                expect('}');
                return out;
            }
        }

        private List<Object> array() {
            pos++;
            List<Object> out = new ArrayList<>();
            skip();
            if (peek(']')) {
                pos++;
                return out;
            }
            while (true) {
                out.add(value());
                skip();
                if (peek(',')) {
                    pos++;
                    continue;
                }
                expect(']');
                return out;
            }
        }

        private String string() {
            expect('"');
            StringBuilder out = new StringBuilder();
            while (true) {
                if (pos >= text.length()) throw error("Unterminated string");
                char c = text.charAt(pos++);
                if (c == '"') return out.toString();
                if (c != '\\') {
                    out.append(c);
                    continue;
                }
                if (pos >= text.length()) throw error("Unterminated escape");
                char e = text.charAt(pos++);
                switch (e) {
                    case '"', '\\', '/' -> out.append(e);
                    case 'b' -> out.append('\b');
                    case 'f' -> out.append('\f');
                    case 'n' -> out.append('\n');
                    case 'r' -> out.append('\r');
                    case 't' -> out.append('\t');
                    case 'u' -> {
                        if (pos + 4 > text.length()) throw error("Bad unicode escape");
                        out.append((char) Integer.parseInt(text.substring(pos, pos + 4), 16));
                        pos += 4;
                    }
                    default -> throw error("Bad escape");
                }
            }
        }

        private Double number() {
            int start = pos;
            while (pos < text.length()) {
                char c = text.charAt(pos);
                if ((c >= '0' && c <= '9') || c == '-' || c == '+' || c == '.' || c == 'e' || c == 'E') pos++;
                else break;
            }
            if (start == pos) throw error("Unexpected character");
            return Double.parseDouble(text.substring(start, pos));
        }

        private boolean peek(char c) {
            return pos < text.length() && text.charAt(pos) == c;
        }

        private void expect(char c) {
            if (pos >= text.length() || text.charAt(pos) != c) throw error("Expected " + c);
            pos++;
        }

        private IllegalArgumentException error(String message) {
            return new IllegalArgumentException("JSON " + message + " at " + pos);
        }
    }
}
