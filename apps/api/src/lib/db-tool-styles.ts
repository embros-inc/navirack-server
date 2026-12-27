/**
 * How the database managers look (lib/db-tools.ts gives them the installed theme as --nv-* variables).
 *
 * A work table, not a dressed-up page: these screens are read all day, so data comes first.
 * - Neutral sheet, thin rules, 25 px rows: as many tables and records on screen as possible. No cards.
 * - Saffron only says where you are (current tab, current table). Links are blue, the main button is ink.
 * - One line per record: a long text is cut with an ellipsis, never stretching its row, unless full texts are asked for.
 * - The prefix every table shares (wp8cd100_) leaves the side list, so names fit; it stays, dimmed, in the main list.
 * Colours come from the variables only, so every installed theme works, light and dark.
 */

const BASE_CSS = `
:root{--fs:12.5px;--r:4px;--control:27px;--row:25px;accent-color:var(--nv-check);scrollbar-color:var(--nv-line-strong) transparent}
::selection{background:var(--nv-accent-soft);color:var(--nv-ink)}
body{font-family:var(--nv-font);font-size:var(--fs);line-height:1.45;background:var(--nv-sheet);color:var(--nv-ink);-webkit-font-smoothing:antialiased}
body *{text-shadow:none!important}
a,a:visited{color:var(--nv-info);text-decoration:none;text-underline-offset:3px}
a:hover{color:var(--nv-info);text-decoration:underline}
:focus-visible{outline:2px solid var(--nv-info);outline-offset:1px}
input::placeholder,textarea::placeholder{color:var(--nv-ink-muted)!important;opacity:1}
input[type=checkbox],input[type=radio]{width:14px;height:14px;vertical-align:-2px}
.nv-prefix{color:var(--nv-ink-muted);font-weight:400}
#menu .nv-prefix,#pma_navigation .nv-prefix{display:none}
@media (pointer:coarse){:root{--control:36px;--row:34px}}
`;

export const ADMINER_CSS = BASE_CSS + `
html{--bg:var(--nv-sheet);--fg:var(--nv-ink);--dim:var(--nv-side);--lit:var(--nv-accent-soft)}
body{margin:0}
.version,#version,.doc,#menu h1{display:none}
/* Side list */
#menu{margin:0;padding:0;background:var(--nv-side);border:0;border-inline-end:1px solid var(--nv-rule);box-sizing:border-box;color:var(--nv-ink);scrollbar-width:thin}
#menu p.links{display:grid;grid-template-columns:1fr 1fr;gap:2px 8px;margin:0;padding:10px 12px;border:0;border-bottom:1px solid var(--nv-rule);background:none}
#menu p.links a,#menu p.links a:visited{margin:0;padding:3px 0;color:var(--nv-ink);white-space:nowrap}
#menu p.links a.active{font-weight:650}
#menu .message{background:none;color:var(--nv-ink-muted);padding:8px 12px}
#tables{list-style:none;margin:0;padding:8px 0;border:0;background:none}
#tables li{display:flex;margin:0;padding:0}
#tables li:hover{background:var(--nv-hover)}
#tables li.nv-current{background:var(--nv-accent-soft)}
#tables li.nv-current a{font-weight:650}
#tables a,#tables a:visited{color:var(--nv-ink);background:none;text-decoration:none}
#tables a.nv-table{flex:1;min-width:0;line-height:calc(var(--row) - 2px);padding:0 0 0 12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#tables a.nv-structure,#tables a.nv-structure:visited{width:30px;display:grid;place-items:center;color:var(--nv-ink-muted);opacity:0}
#tables li:hover a.nv-structure,#tables a.nv-structure:focus-visible{opacity:1}
@media (hover:none){#tables a.nv-structure{opacity:1}}
/* Top bar, titles, tabs */
#breadcrumb{background:var(--nv-sheet);color:var(--nv-ink-muted);border:0;border-bottom:1px solid var(--nv-rule);height:38px;line-height:38px;margin:0;padding:0 16px;box-sizing:border-box;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#breadcrumb a,#breadcrumb a:visited{color:var(--nv-ink-muted)}
#jump input[type=search]{width:190px;margin-inline-end:12px}
#jump.fixed{background:var(--nv-sheet)}
#jump-list{background:var(--nv-sheet);color:var(--nv-ink);border:1px solid var(--nv-rule);border-radius:var(--r);box-shadow:0 8px 24px rgb(10 12 40/.18)}
#content{background:var(--nv-sheet);box-sizing:border-box}
h1,h2,h3{font-family:var(--nv-font);color:var(--nv-ink);background:none;border:0}
h2{font-size:16px;font-weight:650;line-height:1.3;margin:0;padding:12px 0 6px}
h3{font-size:13.5px;font-weight:650;margin:16px 0 8px}
@media not all and (max-width:800px){
#menu{position:fixed;inset:0 auto 0 0;width:248px;overflow:auto}
#breadcrumb{position:fixed;top:0;left:248px;right:0;z-index:5}
#jump{float:inline-end}#jump input[type=search]{margin-inline-end:0}
#content{margin:0 0 0 248px;padding:38px 16px 0}
}
#content > p.links{display:flex;flex-wrap:wrap;margin:0 0 10px;border-bottom:1px solid var(--nv-rule)}
#content > p.links a,#content > p.links a:visited{margin:0 20px 0 0;line-height:28px;color:var(--nv-ink-muted)}
#content > p.links a.active{color:var(--nv-ink);font-weight:650;box-shadow:inset 0 -2px var(--nv-accent)}
/* Fields and buttons */
input:not([type=checkbox]):not([type=radio]):not([type=image]):not([type=hidden]),select,textarea,button:not(.icon){font:400 var(--fs)/1.2 var(--nv-font);min-height:var(--control);box-sizing:border-box;border:1px solid var(--nv-line-strong);border-radius:var(--r);background-color:var(--nv-sheet);color:var(--nv-ink);padding:0 8px;vertical-align:middle}
select[multiple],select[size]:not([size="1"]),textarea{height:auto;padding:6px 8px}
input[type=number]{min-width:5.4em}
input[type=file]{padding:3px}
input[type=submit]:not(.icon),input[type=button]:not(.icon),button:not(.icon){font-weight:550;padding:0 11px;cursor:pointer}
input[type=submit]:hover,button:not(.icon):hover{background-color:var(--nv-hover)}
input[type=submit]:disabled{opacity:.5;cursor:not-allowed}
#content input[type=submit].default,#content form > p > input[type=submit]:first-child{background:var(--nv-ink);color:var(--nv-sheet);border-color:var(--nv-ink)}
input[type=checkbox],input[type=radio]{margin:0 4px}
fieldset{display:inline-flex;align-items:center;flex-wrap:wrap;gap:0 6px;border:0;margin:0 16px 8px 0;padding:0;background:none;vertical-align:top;min-height:var(--control)}
fieldset legend{float:inline-start;padding:0;line-height:var(--control);font-weight:550;color:var(--nv-ink)}
fieldset > div:not(.hidden){display:flex;flex-wrap:wrap;gap:4px 6px;align-items:center}
.icon{filter:none;background-color:color-mix(in srgb,var(--nv-ink-muted) 60%,#000);border-radius:4px}
.icon:hover{background-color:var(--nv-info)}
/* Tables */
table{border-collapse:separate;border-spacing:0;border:1px solid var(--nv-rule);border-width:1px 0 0 1px;margin:0 0 12px;font-size:var(--fs);font-variant-numeric:tabular-nums;background:none}
td,th,.odds tbody tr:nth-child(2n) td,.odds tbody tr:nth-child(2n) th{height:var(--row);line-height:18px;padding:2px 8px;border:1px solid var(--nv-rule);border-width:0 1px 1px 0;background:var(--nv-sheet);box-sizing:border-box;vertical-align:middle}
td{text-align:start}
td.number,td[align=right]{text-align:end}
#content thead th,#content thead td{text-align:start}
thead td,thead th,.odds thead td,.odds thead th{background:var(--nv-side);color:var(--nv-ink-muted);font-weight:550;white-space:nowrap}
#content thead th a,#content thead th a:visited{color:inherit}
tbody th{font-weight:550}
tbody th a,tbody th a:visited{color:var(--nv-ink)}
#content tbody tr:hover td,#content tbody tr:hover th{background:var(--nv-hover)}
#content .checkable .checked td,#content .checkable .checked th{background:var(--nv-accent-soft)}
.column{background:var(--nv-side);border-color:var(--nv-rule)}
tbody td[id^=val]{font-family:var(--nv-mono);font-size:11.5px;max-width:300px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
tbody td[id^=val]:has(textarea,input,select){max-width:none;overflow:visible}
/* The length of the texts was changed: they are shown as asked. */
#content:has(input[name=text_length]:not([value="100"])) table{width:max-content}
#content:has(input[name=text_length]:not([value="100"])) td[id^=val]{max-width:480px;white-space:pre-wrap;overflow-wrap:anywhere}
td i,th i{color:var(--nv-ink-muted);font-style:normal}
/* SQL and messages */
code,pre,kbd,samp,.jush,pre.sqlarea,textarea.sqlarea{font-family:var(--nv-mono);font-size:12px}
#content pre{margin:0 0 8px}
code.jush-sql,code.jush-pgsql{background:var(--nv-side);border-radius:var(--r)}
#content pre > code{display:block;padding:8px 10px}
.jush,.jush-op,.jush-sqlite_quo,.jush-quo,.jush-bac,.jush-bac *,.jush span{color:var(--nv-ink)}
.jush b,.jush a,.jush a:visited{color:var(--nv-info);font-weight:600}
.jush .jush-apo,.jush .jush-sql_apo{color:var(--nv-ok)}
.jush .jush-num{color:var(--nv-accent-text)}
pre.sqlarea,textarea.sqlarea{border:1px solid var(--nv-line-strong);border-radius:var(--r);background:var(--nv-sheet);color:var(--nv-ink);padding:8px 10px;width:100%!important;max-width:100%;height:190px!important;box-sizing:border-box}
.time{color:var(--nv-ink-muted);font-size:inherit}
.message,.error{border:0;border-radius:var(--r);padding:6px 10px;margin:0 0 10px}
.message{background:var(--nv-ok-soft);color:var(--nv-ok)}
.error{background:var(--nv-err-soft);color:var(--nv-err)}
mark{background:var(--nv-accent-soft);color:var(--nv-ink)}
.footer{background:var(--nv-sheet);border:0;border-top:1px solid var(--nv-rule);box-shadow:none;margin:0;padding:8px 0 0}
.footer > div{background:none;padding:0}
`;

export const PHPMYADMIN_CSS = BASE_CSS + `
:root,[data-bs-theme]{--bs-body-bg:var(--nv-sheet);--bs-body-color:var(--nv-ink);--bs-emphasis-color:var(--nv-ink);--bs-secondary-color:var(--nv-ink-muted);--bs-secondary-bg:var(--nv-side);--bs-tertiary-bg:var(--nv-side);
--bs-border-color:var(--nv-rule);--bs-border-radius:4px;--bs-border-radius-sm:4px;--bs-border-radius-lg:4px;--bs-link-color:var(--nv-info);--bs-link-hover-color:var(--nv-info);--bs-link-decoration:none;
--bs-body-font-family:var(--nv-font);--bs-body-font-size:12.5px;--bs-font-monospace:var(--nv-mono)}
html{font-size:var(--fs)}
h1,h2,h3,h4,h5,h6{font-family:var(--nv-font);color:var(--nv-ink);font-weight:650}
h1{font-size:18px}
h2{font-size:16px;margin:0 0 10px}
.icon,img.icon{filter:var(--nv-icon-filter)}
#pma_console_container,#logo,#pmalogoright,#navigation_controls_outer,#goto_pagetop,#lock_page_icon,.pma_quick_warp,#selflink,.alert .icon,
#pma_navigation_tree .block:not(:has(>.container)),#pma_navigation_tree .block > :not(.container){display:none!important}
/* Side list */
#pma_navigation{background:var(--nv-side);color:var(--nv-ink);border-inline-end:1px solid var(--nv-rule)}
#pma_navigation_header{background:none!important;padding:0;margin:0}
#pmalogo,#pma_navigation_header *{background-color:transparent!important}
#navipanellinks{background:none!important;margin:0;padding:6px 8px}
#pma_navigation_content,#pma_navigation_tree,#pma_navigation_tree_content{background:none!important;border:0;margin:0;padding:0;width:100%;box-sizing:border-box}
#pma_navigation_tree_content{overflow-x:hidden;scrollbar-width:thin}
#pma_navigation_tree ul,#pma_navigation_tree li,#pma_navigation_tree .list_container{margin:0;padding:0;border:0;background:none!important;list-style:none;min-height:0;white-space:normal}
#pma_navigation_tree a.hover_show_full{display:block;float:none!important;position:static!important;height:auto!important;line-height:calc(var(--row) - 2px)!important;padding:0 12px!important;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--nv-ink)!important;font-size:var(--fs);text-decoration:none!important}
#pma_navigation_tree li.nav_node_table:hover,#pma_navigation_tree li.view:hover{background:var(--nv-hover)!important}
#pma_navigation_tree li.nav_node_table.selected,#pma_navigation_tree li.view.selected{background:var(--nv-accent-soft)!important}
#pma_navigation_tree li.nav_node_table.selected > a,#pma_navigation_tree li.view.selected > a{font-weight:650}
#pma_navigation_tree li.database > a.hover_show_full{position:sticky!important;top:0;z-index:3;background:var(--nv-side);line-height:44px!important;font-weight:650}
/* With views or procedures, one group each: its button opens it. */
#pma_navigation_tree li:has(> .block > .container){position:relative}
#pma_navigation_tree .new_table a,#pma_navigation_tree .new_view a,#pma_navigation_tree .new_procedure a{color:var(--nv-info)!important;font-style:normal}
#pma_navigation_tree .block:has(>.container){position:absolute;inset:18px 8px auto auto;width:auto;height:auto;z-index:2}
/* Databases that share a prefix (catalogue only): their group is one short line, its button on that line. */
#pma_navigation_tree li.navGroup:not([class*=Container]) > .block:has(>.container){top:1px}
#pma_navigation_tree li.fast_filter{position:sticky;top:44px;z-index:3;display:block;height:auto!important;padding:0 10px 8px;background:var(--nv-side)!important}
#pma_navigation_tree .fast_filter .input-group{display:flex;position:relative;width:auto}
#pma_navigation_tree .fast_filter input.searchClause{font-size:var(--fs);flex:1;width:100%;border-radius:var(--r)!important;padding:0 28px 0 9px;background:var(--nv-sheet);color:var(--nv-ink);border:1px solid var(--nv-line-strong)}
#pma_navigation_tree .fast_filter .searchClauseClear{position:absolute;inset:1px 1px 1px auto;height:auto;width:26px;padding:0;border:0;background:none!important;color:var(--nv-ink-muted)!important;font-size:11px;z-index:5}
#pma_navigation_tree .fast_filter input:placeholder-shown + .searchClauseClear{display:none}
#pma_navigation_resizer{width:4px;background:none}
#pma_navigation_collapser{background:var(--nv-side);color:var(--nv-ink-muted);border-color:var(--nv-rule)}
.navbar-toggler{border-color:var(--nv-line-strong)}
.navbar-toggler-icon{filter:var(--nv-icon-filter)}
#page_settings_icon{right:12px}
/* Where you are, and the tabs */
#floating_menubar{background:var(--nv-sheet)!important;border-bottom:1px solid var(--nv-rule)}
.breadcrumb-navbar{background:none!important;margin:0;padding:0 16px!important;min-height:34px;align-items:center;font-size:var(--fs);flex-wrap:nowrap;--bs-breadcrumb-divider-color:var(--nv-ink-muted)}
.breadcrumb-navbar .breadcrumb-item,.breadcrumb-navbar a{color:var(--nv-ink-muted)!important;white-space:nowrap}
.breadcrumb-navbar .breadcrumb-item:last-child a{color:var(--nv-ink)!important;font-weight:650}
.breadcrumb-navbar .icon{display:none}
#topmenucontainer,#topmenucontainer .navbar,#topmenu,.nav-item{background:none!important;border:0;margin:0;padding:0!important}
#topmenucontainer{padding:0 8px!important}
#topmenu .nav-link{line-height:30px;padding:0 9px!important;color:var(--nv-ink-muted)!important;border:0!important;border-radius:0;background:none!important;font-size:var(--fs);font-weight:450}
#topmenu .nav-link:hover{color:var(--nv-ink)!important}
#topmenu .nav-item.active .nav-link,#topmenu .nav-link.active{color:var(--nv-ink)!important;font-weight:650;box-shadow:inset 0 -2px var(--nv-accent)}
.nav-tabs,.nav-pills{border-bottom:1px solid var(--nv-rule)}
#page_content .nav-link{color:var(--nv-ink-muted);background:none;border:0;border-radius:0;padding:5px 9px}
#page_content .nav-link.active{color:var(--nv-ink);font-weight:650;box-shadow:inset 0 -2px var(--nv-accent)}
#page_content{padding:10px 16px 40px;margin:0}
/* Fields and buttons */
.btn,input[type=submit],input[type=button],input[type=reset]{min-height:var(--control);line-height:1.2;padding:3px 11px;font-family:var(--nv-font);font-size:var(--fs);font-weight:550;border-radius:var(--r);border:1px solid var(--nv-line-strong);background:var(--nv-sheet)!important;color:var(--nv-ink)!important;box-shadow:none}
.btn:hover,input[type=submit]:hover{background:var(--nv-hover)!important}
.btn-primary,input[type=submit].btn-primary,#button_submit_query{background:var(--nv-ink)!important;color:var(--nv-sheet)!important;border-color:var(--nv-ink)}
.btn-primary:hover,#button_submit_query:hover{background:var(--nv-ink-muted)!important}
.btn-link,.btn-link:hover{border-color:transparent;background:none!important;padding:3px 4px;color:var(--nv-info)!important}
.btn-close{min-height:0;border:0;filter:var(--nv-icon-filter)}
.form-control,.form-select,select,input[type=text],input[type=password],input[type=number],input[type=search],input[type=file],textarea{font-family:var(--nv-font);font-size:var(--fs);line-height:1.3;min-height:var(--control);border:1px solid var(--nv-line-strong);border-radius:var(--r);background-color:var(--nv-sheet);color:var(--nv-ink);padding:3px 8px;box-shadow:none}
.form-select{padding-inline-end:28px}
.form-control:focus,.form-select:focus,select:focus,input:focus,textarea:focus{background-color:var(--nv-sheet);color:var(--nv-ink);border-color:var(--nv-info);box-shadow:none;outline:1px solid var(--nv-info)}
.form-control::file-selector-button{background:var(--nv-side);color:var(--nv-ink)}
.form-check-input{background-color:var(--nv-sheet);border:1px solid var(--nv-line-strong)}
.form-check-input:checked{background-color:var(--nv-check);border-color:var(--nv-check)}
.input-group-text{background:var(--nv-side);color:var(--nv-ink);border-color:var(--nv-line-strong);font-size:var(--fs);padding:3px 8px}
/* Tables */
.table{--bs-table-bg:var(--nv-sheet);--bs-table-color:var(--nv-ink);--bs-table-border-color:var(--nv-rule);--bs-table-striped-bg:var(--nv-sheet);--bs-table-striped-color:var(--nv-ink);--bs-table-hover-bg:var(--nv-hover);--bs-table-hover-color:var(--nv-ink);--bs-table-active-bg:var(--nv-accent-soft);--bs-table-active-color:var(--nv-ink);font-size:var(--fs);border-color:var(--nv-rule);font-variant-numeric:tabular-nums}
.table > :not(caption) > * > *{height:var(--row);line-height:18px;padding:2px 8px;vertical-align:middle;border-width:0 0 1px}
.table > thead > tr > *,.table > tfoot > tr > *{background:var(--nv-side)!important;color:var(--nv-ink-muted)!important;font-weight:550}
.table > thead a{color:inherit!important}
.table tbody th{font-weight:550}
.table tr.marked > *{background:var(--nv-accent-soft)!important;color:var(--nv-ink)!important}
#tablesForm .table,#tablestructure,.table_results{border:1px solid var(--nv-rule);border-collapse:separate;border-spacing:0;margin:0 0 8px}
#tablesForm .table > * > tr > *,#tablestructure > * > tr > *,.table_results > * > tr > *{white-space:nowrap;border-inline-end:1px solid var(--nv-rule)}
#tablesForm td.d-print-none:not(:first-child),#tablestructure td.d-print-none:not(:first-child),.table_results td.d-print-none:not(:first-child){border-inline-end:0;padding:2px 5px}
#tablesForm tbody th a,#tablestructure tbody th{color:var(--nv-ink)}
#tablesForm td,#tablesForm td *{font-family:var(--nv-font)}
#tablesForm td a:not(:hover){color:inherit}
#tablesForm .ic_b_help{display:none}
.table_results tbody td.data{font-family:var(--nv-mono);font-size:11.5px;max-width:300px;overflow:hidden;text-overflow:ellipsis}
.table_results tbody td.data *{white-space:nowrap;text-overflow:ellipsis}
/* Full texts were asked for: they wrap. */
.sqlqueryresults:has(input[name=pftext][value=F]:checked) .table_results{width:max-content!important}
.sqlqueryresults:has(input[name=pftext][value=F]:checked) .table_results tbody td.data{max-width:480px;white-space:pre-wrap;overflow-wrap:anywhere}
.sqlqueryresults:has(input[name=pftext][value=F]:checked) .table_results tbody td.data *{white-space:inherit}
.table_results th.column_action{position:static!important}
.table_results .cDrop{opacity:.5}
.cEdit .edit_box{min-width:240px}
.cEdit,.cList,.cPointer{background:var(--nv-sheet)!important;color:var(--nv-ink);border-color:var(--nv-rule)!important}
caption,.tblHeaders{caption-side:top;background:none!important;color:var(--nv-ink)!important;font-size:13.5px;font-weight:650;padding:8px 0}
#insertForm textarea,#insertForm .CodeMirror{width:560px;max-width:100%;height:84px}
#insertForm .table td{text-align:start}
/* The query, and what surrounds the records */
#tableFilter{border:0;margin:0 0 10px!important}
#tableFilter .card-header{display:none}
#tableFilter .card-body{padding:0;margin:0}
#filterText{width:260px;max-width:100%}
.result_query .alert-success{background:none;color:var(--nv-ink-muted);padding:4px 0}
.sqlOuter{background:var(--nv-side)!important;border:0!important;border-radius:var(--r) var(--r) 0 0;padding:8px 10px!important;margin:0;max-height:120px;overflow:auto}
.sqlOuter,.sqlOuter *,.CodeMirror,.CodeMirror *{font-family:var(--nv-mono)!important;font-size:12px;color:var(--nv-ink)}
.sqlOuter pre{margin:0}
.CodeMirror{background:var(--nv-sheet);border:1px solid var(--nv-line-strong);border-radius:var(--r)}
.CodeMirror-gutters{background:var(--nv-side);border-color:var(--nv-rule)}
.CodeMirror-linenumber{color:var(--nv-ink-muted)}
.CodeMirror-cursor{border-color:var(--nv-ink)}
.cm-keyword,.cm-keyword a{color:var(--nv-info)!important;font-weight:600;text-decoration:none!important;border:0!important}
.cm-variable-2{color:var(--nv-ink)!important}
.cm-string{color:var(--nv-ok)!important}
.cm-number{color:var(--nv-accent-text)!important}
.cm-operator,.cm-punctuation,.cm-bracket,.cm-comment{color:var(--nv-ink-muted)!important}
.result_query .tools{background:var(--nv-side)!important;border:0;border-radius:0 0 var(--r) var(--r);padding:0 10px 8px!important;margin:0 0 8px;color:transparent!important;text-align:start}
.result_query .tools a{color:var(--nv-info)!important}
.result_query .tools label{color:var(--nv-ink)}
.result_query .tools form{display:inline;margin-inline-end:8px}
table.navigation{background:none!important;border:0;margin:0 0 8px!important;width:auto;box-shadow:none}
table.navigation td{padding:0 8px 0 0!important;background:none!important;color:var(--nv-ink)!important;border:0;white-space:nowrap}
table.navigation .navigation_separator{display:none}
@media (max-width:767px){
table.navigation{display:block;overflow-x:auto;max-width:100%}
#table_name_col_no{position:static!important}
#table_name_col_no td{height:auto!important}
#table_columns{margin-top:0!important}
}
form[name=displayOptionsForm] .mb-3{margin-bottom:8px!important}
/* Groups, cards, dialogs, messages */
.card,.list-group-item{background:none!important;border:1px solid var(--nv-rule);color:var(--nv-ink);box-shadow:none!important}
.card-header{background:none!important;box-shadow:none!important;font-size:var(--fs);border-color:var(--nv-rule);color:var(--nv-ink)!important;font-weight:650;padding:7px 12px}
.card-body{padding:10px 12px}
.card-footer,.tblFooters{background:none!important;border-color:var(--nv-rule)!important}
fieldset,.pma-fieldset{background:none!important;border:0;border-top:1px solid var(--nv-rule);border-radius:0;margin:12px 0 0;padding:10px 0!important;box-shadow:none!important;color:var(--nv-ink)}
fieldset legend,.pma-fieldset legend{float:none;width:auto;font-family:var(--nv-font);font-size:13.5px;font-weight:650;color:var(--nv-ink)!important;background:none!important;border:0!important;box-shadow:none!important;margin:0 0 4px;padding:0 8px 0 0!important}
.dropdown-menu,.modal-content,.ui-dialog,.ui-widget-content{background:var(--nv-sheet)!important;border:1px solid var(--nv-rule)!important;border-radius:var(--r);color:var(--nv-ink)!important;box-shadow:0 8px 24px rgb(10 12 40/.18)}
.ui-dialog-titlebar,.ui-widget-header{background:var(--nv-side)!important;color:var(--nv-ink)!important;border-color:var(--nv-rule)!important}
.dropdown-item{color:var(--nv-ink);font-size:var(--fs)}
.dropdown-item:hover{background:var(--nv-hover);color:var(--nv-ink)}
label[for],.checkall_box + label{color:var(--nv-ink)}
code{color:var(--nv-ink)}
#table_name_col_no{background:var(--nv-sheet)!important}
.text-muted{color:var(--nv-ink-muted)!important}
.alert,.error,.success,.notice{border:0;border-radius:var(--r);padding:6px 10px;margin:0 0 8px;background:var(--nv-info-soft);color:var(--nv-ink)}
.alert-success,.success{background:var(--nv-ok-soft);color:var(--nv-ok)}
.alert-danger,.error{background:var(--nv-err-soft);color:var(--nv-err)}
`;

/**
 * Only for a tool opened from the panel, which signs in and out by itself and shows one database: no server level,
 * no session links, and the script below for the side list on a phone. Installed from the catalogue on its own domain, the tool keeps them.
 */
export const SESSION_CSS = {
  adminer: '#lang,.logout,#logout,#dbs{display:none}',
  phpmyadmin: `
#pma_navigation_collapser{display:none}
@media (max-width:767px){
/* The script opens and closes it (html.nv-open): phpMyAdmin's own way covers the page at every start. */
#pma_navigation{visibility:hidden;width:100%!important}
.nv-open #pma_navigation,#pma_navigation_collapser{visibility:visible}
#pma_navigation_resizer{display:none}
#floating_menubar{margin:0!important}
#pma_navigation_collapser{display:grid!important;place-items:center;left:auto!important;right:0;width:44px;height:34px;border:0;background:var(--nv-sheet);color:var(--nv-ink);font-size:0}
#pma_navigation_collapser::before{content:"\\2630";font-size:17px}
#page_settings_icon{display:none!important}
.breadcrumb-navbar{padding-inline-end:52px!important;overflow:hidden}
}
#pma_navigation_header,.breadcrumb-navbar .breadcrumb-item:first-child{display:none!important}
.breadcrumb-navbar .breadcrumb-item:nth-child(2)::before{display:none}
.breadcrumb-navbar .breadcrumb-item:nth-child(2){padding-left:0}
`,
} as const;

/**
 * Takes the prefix shared by every table out of their names (see .nv-prefix) without removing it from the text, so the
 * tools' own filters still find "wp_posts"; keeps the current table in sight. ASCII only (routes/db-tools.ts).
 */
export const NAMES_SCRIPT = `(function(){var prefix=null,last=null,queued=false;`
  + `function shared(names){if(names.length<3)return'';var p=names[0];names.forEach(function(n){while(n.indexOf(p)!==0)p=p.slice(0,-1)});return p.slice(0,p.lastIndexOf('_')+1)}`
  + `function run(){`
  + `var side=document.querySelectorAll('#tables a.nv-table,#pma_navigation_tree li.nav_node_table>a.hover_show_full,#pma_navigation_tree li.view>a.hover_show_full');`
  + `var main=document.querySelectorAll('#tablesForm tr[id^=row_tbl_]>th>a,#content th>a[id^="Table-"]');`
  + `if(prefix===null&&side.length)prefix=shared([].map.call(side,function(a){return a.textContent.trim()}));`
  + `if(prefix)[side,main].forEach(function(list){[].forEach.call(list,function(a){var n=a.textContent.trim();if(a.querySelector('.nv-prefix')||n.indexOf(prefix)!==0||n===prefix)return;`
  + `var s=document.createElement('span');s.className='nv-prefix';s.textContent=prefix;if(!a.title)a.title=n;a.textContent=n.slice(prefix.length);a.insertBefore(s,a.firstChild)})});`
  + `var hint=/^fr/.test(document.documentElement.lang)?'Filtrer les tables':'Filter tables';[].forEach.call(document.querySelectorAll('#pma_navigation .searchClause'),function(i){if(i.placeholder!==hint)i.placeholder=hint});`
  + `var on=document.querySelector('#pma_navigation_tree li.nav_node_table.selected,#tables li.nv-current');if(on&&on!==last){last=on;setTimeout(function(){var t=on.getBoundingClientRect();if(t.top<100||t.bottom>innerHeight){var box=on.closest('#pma_navigation_tree_content,#menu');if(box&&box.scrollHeight>box.clientHeight)box.scrollTop+=t.top-innerHeight/2}},700)}}`
  // On a phone, phpMyAdmin's side list fills the screen: its button toggles it, and choosing a table closes it.
  + `function phone(){document.addEventListener('click',function(e){if(innerWidth>767||!e.target.closest)return;var c=document.documentElement.classList;`
  + `if(e.target.closest('#pma_navigation_collapser')){e.stopImmediatePropagation();c.toggle('nv-open')}else if(e.target.closest('#pma_navigation_tree a.hover_show_full'))c.remove('nv-open')},true)}`
  + `function start(){phone();run();new MutationObserver(function(){if(!queued){queued=true;setTimeout(function(){queued=false;run()},50)}}).observe(document.body,{childList:true,subtree:true,attributes:true,attributeFilter:['class']})}`
  + `if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',start);else start()})();`;

/**
 * phpMyAdmin installed from the catalogue reads our stylesheet BEFORE its own theme (an @import can only come first):
 * an id in front of every selector makes ours win all the same.
 */
export const outrank = (css: string) => `:is(#nv,:root){${css.replace(/(^|[}\n])(?::root|html)(?=[{,])/g, '$1&')}}`;
