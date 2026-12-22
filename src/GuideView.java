package featureatlas;

import javax.swing.*;
import javax.swing.tree.*;
import javax.swing.event.*;
import java.awt.*;
import java.awt.event.*;
import java.util.*;
import java.util.List;
import java.util.function.Consumer;

// Pure Swing view. IDE actions are delegated to the tool window so selection and navigation can be tested headlessly.
final class GuideView extends JPanel {
    static class At { String file, path, text; int line; }
    static class Edge { String name; At at; boolean write; }
    static class Part { String title, group; At at; int end; }
    static class Fn {
        String name, note, group;
        At at, header;
        int end;
        boolean stale, override;
        List<Part> parts;
        List<String> delta;
        List<Edge> calls, refs, state;
        List<At> external;
    }
    static class Field { String name, type, note; At at; List<Edge> uses; }
    static class Group { String id, title, note, question; List<String> route; }
    static class Stats {
        int scanned, parsed, reused;
        List<String> changed, shifted, affected, removed, fields;
    }
    static class Module { String id, title, component;
        @Override public String toString() { return title; } }
    static class Model {
        List<Fn> methods;
        List<Group> groups;
        List<Field> fields;
        List<Edge> types;
        List<String> warnings;
        Stats stats;
        String error;
        String moduleId;
        List<Module> modules;
    }
    record Item(String title, String key, At target) {
        @Override public String toString() { return title; }
    }
    final JTextField search = new JTextField();
    final JCheckBox follow = new JCheckBox("Follow",true);
    final JComboBox<String> mode = new JComboBox<>(new String[]{"Features","Files","State","Changes"});
    final JComboBox<Module> moduleBox = new JComboBox<>();
    final JTextArea summary = new JTextArea(3,15);
    final JLabel status = new JLabel("Reading local source…");
    final JTree tree = tree(), context = tree();
    final Map<String,Fn> methods = new LinkedHashMap<>();
    final Map<String,Field> fields = new LinkedHashMap<>();
    final Map<String,Group> groups = new LinkedHashMap<>();
    final Consumer<At> open;
    private final Consumer<String> selectModule;
    final JButton go = new JButton("Locate");
    private Model data;
    private String key, section = "";
    private At current;
    private boolean syncing;

    GuideView(Consumer<At> open, Runnable refresh, Runnable followNow, Consumer<String> selectModule) {
        super(new BorderLayout(0,5));
        this.open = open;
        this.selectModule = selectModule;
        setBorder(BorderFactory.createEmptyBorder(6,6,6,6));
        moduleBox.setToolTipText("Select a module to review");
        moduleBox.addActionListener(e -> {
            if (syncing) return;
            Module m = (Module) moduleBox.getSelectedItem();
            if (m != null) selectModule.accept(m.id);
        });
        JPanel moduleRow = new JPanel(new BorderLayout(4,0));
        moduleRow.add(new JLabel("Module"),BorderLayout.WEST);
        moduleRow.add(moduleBox,BorderLayout.CENTER);
        JPanel actions = new JPanel(new BorderLayout(4,0));
        JPanel right = new JPanel(new FlowLayout(FlowLayout.RIGHT,2,0));
        var reload = new JButton("Refresh");
        reload.addActionListener(e -> refresh.run());
        go.addActionListener(e -> { if (current!=null) open.accept(current); });
        go.setEnabled(false);
        follow.setToolTipText("Follow the current editor function and section");
        follow.addActionListener(e -> followNow.run());
        right.add(follow); right.add(go); right.add(reload);
        actions.add(mode,BorderLayout.WEST);
        actions.add(right,BorderLayout.EAST);
        search.setToolTipText("Search features, sections, functions, state, or .cpp line numbers");
        search.putClientProperty("JTextField.placeholderText","Search functions, state, sections, or line numbers");
        JPanel top = new JPanel(new BorderLayout(0,5));
        JPanel head = new JPanel(new BorderLayout(0,5));
        head.add(moduleRow,BorderLayout.NORTH);
        head.add(actions,BorderLayout.CENTER);
        top.add(head,BorderLayout.NORTH);
        top.add(search,BorderLayout.CENTER);
        add(top,BorderLayout.NORTH);
        tree.getAccessibleContext().setAccessibleName("Module outline");
        context.getAccessibleContext().setAccessibleName("Context and call sites");
        summary.setEditable(false);
        summary.setOpaque(false);
        summary.setLineWrap(true);
        summary.setWrapStyleWord(true);
        summary.setFont(UIManager.getFont("Label.font"));
        var bottom = new JPanel(new BorderLayout(0,4));
        var text = new JScrollPane(summary);
        text.setBorder(BorderFactory.createEmptyBorder());
        bottom.add(text,BorderLayout.NORTH);
        bottom.add(new JScrollPane(context),BorderLayout.CENTER);
        var split = new JSplitPane(JSplitPane.VERTICAL_SPLIT,new JScrollPane(tree),bottom);
        split.setResizeWeight(.48);
        split.setDividerLocation(310);
        split.setContinuousLayout(true);
        split.setBorder(null);
        add(split,BorderLayout.CENTER);
        add(status,BorderLayout.SOUTH);
        setMinimumSize(new Dimension(220,230));
        mode.addActionListener(e -> rebuild());
        search.getDocument().addDocumentListener(new DocumentListener() {
            public void insertUpdate(DocumentEvent e) { rebuild(); }
            public void removeUpdate(DocumentEvent e) { rebuild(); }
            public void changedUpdate(DocumentEvent e) { rebuild(); }
        });
        tree.addTreeSelectionListener(e -> {
            if (syncing) return;
            Item item = selected(tree);
            if (item!=null && item.key!=null) showItem(item.key,"",item.target);
        });
        bind(tree);
        bind(context);
    }

    private static JTree tree() {
        JTree t=new JTree(new DefaultMutableTreeNode());
        t.setRootVisible(false);
        t.setShowsRootHandles(true);
        t.setToggleClickCount(2);
        t.setRowHeight(0);
        return t;
    }

    private static Item selected(JTree t) {
        Object last=t.getLastSelectedPathComponent();
        return last instanceof DefaultMutableTreeNode n && n.getUserObject() instanceof Item i ? i : null;
    }

    private void bind(JTree t) {
        Runnable activate=()->{
            Item item=selected(t);
            if (item==null) return;
            if (item.target!=null) open.accept(item.target);
            else if (item.key!=null) showItem(item.key,"",null);
        };
        t.addMouseListener(new MouseAdapter(){
            public void mouseClicked(MouseEvent e){
                if (SwingUtilities.isLeftMouseButton(e) && e.getClickCount()==2 &&
                    t.getPathForLocation(e.getX(),e.getY())!=null) activate.run();
            }
        });
        t.getInputMap().put(KeyStroke.getKeyStroke("alt ENTER"),"inspect");
        t.getActionMap().put("inspect",new AbstractAction(){
            public void actionPerformed(ActionEvent e){
                Item item=selected(t);
                if(item!=null && item.key!=null)followTo(item.key,"",null);
            }
        });
        t.getInputMap().put(KeyStroke.getKeyStroke("ENTER"),"jump");
        t.getActionMap().put("jump",new AbstractAction(){
            public void actionPerformed(ActionEvent e){activate.run();}
        });
    }

    void notice(String text) {status.setText(text); status.setToolTipText(text);}

    void load(Model model) {
        String previousId = data == null ? null : data.moduleId;
        data=model;
        methods.clear(); fields.clear(); groups.clear();
        if(model.methods!=null) for (Fn m:model.methods) methods.put(m.name,m);
        if(model.fields!=null) for (Field f:model.fields) fields.put(f.name,f);
        if(model.groups!=null) for (Group g:model.groups) groups.put(g.id,g);
        // Switching modules drops old search and selection so positions never leak across modules.
        if(previousId!=null && !Objects.equals(previousId,model.moduleId)){
            key=null; section=""; current=null;
            search.setText("");
        }
        if(!keyValid(key)) key=defaultKey();
        syncing=true;
        try{syncModules(model);}finally{syncing=false;}
        rebuild();
        showItem(key,"",null);
        Stats s=data.stats;
        notice(data.warnings!=null && !data.warnings.isEmpty() ? data.warnings.getFirst()
            : "Analyzed "+s.parsed+"  ·  Reused "+s.reused+"  ·  External files "+s.scanned+
            "  ·  Double-click to open / Alt+Enter to trace");
    }

    // Error snapshots keep the module selector but clear source content so stale results never show.
    void showError(Model model) {
        data=null;
        methods.clear(); fields.clear(); groups.clear();
        key=null; section=""; current=null;
        syncing=true;
        try{syncModules(model);}finally{syncing=false;}
        tree.setModel(new DefaultTreeModel(new DefaultMutableTreeNode()));
        context.setModel(new DefaultTreeModel(new DefaultMutableTreeNode()));
        summary.setText("");
        go.setEnabled(false);
        notice(model.error!=null ? model.error : "Index incomplete");
    }

    String moduleId() { return data == null ? null : data.moduleId; }

    String moduleForComponent(String component) {
        if (data == null || data.modules == null) return null;
        for (Module m : data.modules) if (m.component != null && m.component.equals(component)) return m.id;
        return null;
    }

    private boolean keyValid(String k) {
        if (k == null) return false;
        if (k.startsWith("@")) return groups.containsKey(k.substring(1));
        return methods.containsKey(k) || fields.containsKey(k);
    }

    private String defaultKey() {
        return data.groups.isEmpty() ? null : "@" + data.groups.getFirst().id;
    }

    private void syncModules(Model model) {
        if (model.modules == null) return;
        List<Module> list = model.modules;
        if (list.size() != moduleBox.getItemCount() || !sameModules(list)) {
            moduleBox.removeAllItems();
            for (Module m : list) moduleBox.addItem(m);
        }
        Module selected = null;
        for (int i = 0; i < moduleBox.getItemCount(); i++) {
            Module m = moduleBox.getItemAt(i);
            if (m.id != null && m.id.equals(model.moduleId)) { selected = m; break; }
        }
        if (selected != null) {
            if (selected != moduleBox.getSelectedItem()) moduleBox.setSelectedItem(selected);
        } else if (moduleBox.getSelectedIndex() != -1) {
            // The active id left the list (e.g. a failed module); clear the selection so another module can be picked.
            moduleBox.setSelectedIndex(-1);
        }
    }

    private boolean sameModules(List<Module> list) {
        for (int i = 0; i < list.size(); i++) {
            Module a = list.get(i), b = moduleBox.getItemAt(i);
            if (!Objects.equals(a.id, b.id) || !Objects.equals(a.title, b.title) ||
                !Objects.equals(a.component, b.component)) return false;
        }
        return true;
    }

    private static DefaultMutableTreeNode add(DefaultMutableTreeNode root,String label,String key,At at){
        String suffix=at==null?"":"   "+(at.file.endsWith(".h")?"H":"L")+at.line;
        var n=new DefaultMutableTreeNode(new Item(label+suffix,key,at));
        root.add(n);
        return n;
    }

    private static DefaultMutableTreeNode folder(DefaultMutableTreeNode parent,String title){
        return add(parent,title,null,null);
    }

    private void fn(DefaultMutableTreeNode parent,Fn m,boolean parts){
        if(m==null)return;
        var node=add(parent,(m.stale?"△ ":"")+m.name,m.name,m.at);
        if(parts) for (Part p:m.parts) add(node,p.title,m.name,p.at);
    }

    private void changes(DefaultMutableTreeNode root,String name,List<String> names){
        var parent=folder(root,name+"  "+names.size());
        for(String s:names){
            if(methods.containsKey(s))fn(parent,methods.get(s),false);
            else folder(parent,s);
        }
    }

    private void rebuild() {
        if(data==null)return;
        var root=new DefaultMutableTreeNode();
        String q=search.getText().strip().toLowerCase(Locale.ROOT);
        if(!q.isEmpty()){
            int line=-1;
            try{line=Integer.parseInt(q.replaceFirst("^l",""));}catch(NumberFormatException ignored){}
            for(Group g:groups.values()) if((g.title+g.question).contains(q))add(root,g.title,"@"+g.id,null);
            for(Fn m:methods.values()){
                boolean inside=m.at.file.endsWith(".cpp")&&m.at.line<=line&&line<=m.end;
                if(inside||(m.name+m.note).toLowerCase(Locale.ROOT).contains(q))fn(root,m,false);
                for(Part p:m.parts)if((inside&&p.at.line<=line&&line<=p.end)||p.title.toLowerCase(Locale.ROOT).contains(q))
                    add(root,p.title,m.name,p.at);
            }
            for(Field f:fields.values())if((f.name+f.note).toLowerCase(Locale.ROOT).contains(q))add(root,f.name,f.name,f.at);
        }else switch(mode.getSelectedIndex()){
            case 0 -> {
                for(Group g:groups.values()){
                    var parent=add(root,g.title,"@"+g.id,null);
                    for(String s:g.route)fn(parent,methods.get(s),true);
                    for(Fn m:methods.values())if(g.id.equals(m.group)&&!g.route.contains(m.name))fn(parent,m,true);
                }
            }
            case 1 -> {
                var cpp=folder(root,".cpp  implementation"); var header=folder(root,".h  declarations and inline");
                for(Fn m:methods.values()){
                    if(m.at.file.endsWith(".cpp"))fn(cpp,m,true);
                    if(m.header!=null)add(header,m.name,m.name,m.header);
                }
                for(Field f:fields.values())if(f.at!=null)add(header,f.name,f.name,f.at);
                if(data.types!=null) for(Edge t:data.types)add(header,t.name,null,t.at);
                var sorted=Collections.list(header.children());
                sorted.sort(Comparator.comparingInt(n->((Item)((DefaultMutableTreeNode)n).getUserObject()).target.line));
                for(var child:sorted) header.add((DefaultMutableTreeNode)child);
            }
            case 2 -> {for(Field f:fields.values())add(root,f.name,f.name,f.at);}
            case 3 -> {
                Stats s=data.stats;
                changes(root,"Changed in this scan",s.changed);
                var declarations=folder(root,"Field changes  "+s.fields.size());
                for(String name:s.fields){
                    Field f=fields.get(name);
                    if(f!=null)add(declarations,name,name,f.at);
                    else folder(declarations,"Removed "+name);
                }
                changes(root,"Direct calls and shared-state links",s.affected);
                changes(root,"Line shifts only",s.shifted);
                changes(root,"Removed",s.removed);
                changes(root,"Differs from guide baseline",methods.values().stream().filter(m->m.stale).map(m->m.name).toList());
                for(String warn:data.warnings)folder(root,warn);
            }
        }
        syncing=true;
        try{
            tree.setModel(new DefaultTreeModel(root));
            if(q.isEmpty()&&mode.getSelectedIndex()==3)tree.expandRow(0);
            highlight();
        }finally{syncing=false;}
    }

    private void highlight(){
        var root=(DefaultMutableTreeNode)tree.getModel().getRoot();
        var nodes=root.preorderEnumeration();
        DefaultMutableTreeNode best=null;
        int score=0;
        while(nodes.hasMoreElements()){
            var n=(DefaultMutableTreeNode)nodes.nextElement();
            if(!(n.getUserObject() instanceof Item i)||key==null||!key.equals(i.key))continue;
            int rank=1;
            if(i.target!=null && current!=null && i.target.path.equals(current.path) && i.target.line==current.line)rank+=4;
            if(n.getParent() instanceof DefaultMutableTreeNode p && p.getUserObject() instanceof Item g &&
               methods.containsKey(key) && ("@"+methods.get(key).group).equals(g.key))rank++;
            if(rank>score){best=n;score=rank;}
        }
        if(best!=null){
            var path=new TreePath(best.getPath());
            tree.setSelectionPath(path);
            tree.scrollPathToVisible(path);
        } else tree.clearSelection();
    }

    void followLine(String path,int line) {
        if(data==null)return;
        for(Fn m:methods.values()){
            if(m.at.path.equals(path)&&line>=m.at.line&&line<=m.end){
                for(Part p:m.parts)if(line>=p.at.line&&line<=p.end){followTo(m.name,p.title,p.at);return;}
                followTo(m.name,"",m.at);return;
            }
            if(m.header!=null&&m.header.path.equals(path)&&m.header.line==line){followTo(m.name,"",m.header);return;}
            for(At at:m.external)if(at.path.equals(path)&&at.line==line){followTo(m.name,"External reference",at);return;}
        }
        for(Field f:fields.values())if(f.at!=null&&f.at.path.equals(path)&&f.at.line==line){followTo(f.name,"",f.at);return;}
    }

    private void followTo(String name,String title,At at){
        if(at!=null&&name.equals(key)&&title.equals(section)&&current!=null&&current.path.equals(at.path)&&current.line==at.line)return;
        showItem(name,title,at);
        syncing=true;
        try{highlight();}finally{syncing=false;}
    }

    private void edges(DefaultMutableTreeNode root,String title,List<Edge> items) {
        if(items.isEmpty())return;
        var folder=folder(root,title+"  "+items.size());
        for(Edge e:items)add(folder,e.name,e.name,e.at);
    }

    private void showItem(String name,String title,At at){
        key=name;
        section=title;
        current=at;
        var root=new DefaultMutableTreeNode();
        String text="";
        if(name==null){
            // No selectable item: keep the panel empty.
        }else if(name.startsWith("@")){
            Group g=groups.get(name.substring(1));
            if(g!=null){
                text=g.question+"  "+g.note;
                var list=folder(root,"Reading order");
                for(String s:g.route)fn(list,methods.get(s),false);
                var shared=folder(root,"Related sections");
                for(Fn m:methods.values())for(Part p:m.parts)if(g.id.equals(p.group))add(shared,p.title,m.name,p.at);
            }
        }else if(methods.containsKey(name)){
            Fn m=methods.get(name);
            if(current==null)current=m.at;
            if(title.isEmpty()&&at!=null)for(Part p:m.parts)if(p.at==at)section=p.title;
            Group mg=groups.get(m.group);
            String groupTitle=mg!=null?mg.title:(m.group==null?"":m.group);
            for(Part p:m.parts)if(p.title.equals(section)){Group pg=groups.get(p.group);if(pg!=null)groupTitle=pg.title;}
            text=(m.stale?"△ Needs review  ":"")+groupTitle+" / "+name+
                (section.isEmpty()?"":" · "+section)+"\n"+m.note;
            add(root,"Definition",name,m.at);
            if(m.header!=null && !m.header.path.equals(m.at.path))add(root,"Header declaration",name,m.header);
            if(!m.delta.isEmpty()){
                var changes=folder(root,"Relationship changes in this scan");
                for(String change:m.delta)folder(changes,change);
            }
            if(!m.parts.isEmpty()){
                var dir=folder(root,"Sections");
                for(Part p:m.parts)add(dir,p.title,name,p.at);
            }
            edges(root,"Called by",m.refs);
            edges(root,"Calls",m.calls);
            edges(root,"State writes",distinct(m.state,true));
            edges(root,"Reads and other references",distinct(m.state,false));
            if(!m.external.isEmpty()){
                var ext=folder(root,"External call sites");
                for(At target:m.external)add(ext,target.file,name,target);
            }
        }else if(fields.containsKey(name)){
            Field f=fields.get(name);
            if(current==null)current=f.at;
            text=f.name+" · "+f.type+"\n"+f.note;
            if(f.at!=null)add(root,"Declaration",name,f.at);
            edges(root,"Direct writes",f.uses.stream().filter(e->e.write).toList());
            edges(root,"Reads and other references",f.uses.stream().filter(e->!e.write).toList());
        }
        go.setEnabled(current!=null);
        summary.setText(text);
        summary.setCaretPosition(0);
        context.setModel(new DefaultTreeModel(root));
        for(int i=0;i<context.getRowCount();i++)context.expandRow(i);
        context.scrollRowToVisible(0);
    }

    private static List<Edge> distinct(List<Edge> edges,boolean write){
        var seen=new HashSet<String>();
        return edges.stream().filter(e->e.write==write&&seen.add(e.name)).toList();
    }
}
