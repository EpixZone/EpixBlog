const assert = require("node:assert/strict");
const {webcrypto} = require("node:crypto");
const {readFileSync} = require("node:fs");
const path = require("node:path");
const {DatabaseSync} = require("node:sqlite");
const {test} = require("node:test");


const source = name => readFileSync(path.join(__dirname, "..", name), "utf8");
const rulesPath = "data/users/content.json";
const rules = source("data-default/users/content-default.json");
const schema = JSON.parse(source("dbschema.json"));
const encodeFile = value => Buffer.from(value).toString("base64");

function element() {
  const children = new Map();
  return {
    hidden: true, disabled: false, reset() {},
    querySelector(selector) {
      if (!children.has(selector)) children.set(selector, element());
      return children.get(selector);
    },
  };
}

// node --test isolates this file in its own process. Load the bundled app
// normally with a stub transport and a fresh page and DOM for each test.
globalThis.window = {EpixFrame: class { log() {} }, crypto: webcrypto};
globalThis.$ = () => ({text() { return this; }, html() { return ""; }});
globalThis.Time = {timestamp: () => 1234};
globalThis.Text = {encodeFile, jsonEncode: value => encodeFile(JSON.stringify(value))};
require("../js/utils/BlogAuthors.js");
require("../js/EpixBlog.js");
const Blog = window.Page.constructor;

function fixture(owner = false) {
  globalThis.document = element();
  const calls = [];
  const page = globalThis.Page = new Blog();
  const store = {raw: rules, confirm: true, allowed: true};
  page.site_info = {auth_address: "device1", xid_directory: "alice.epix", cert_user_id: "alice@xid.epix",
    settings: {own: owner}, privatekey: owner, content: {}, address: "blog"};
  page.data = {posting_xid: owner ? null : "alice.epix"};
  page.authors = new window.BlogAuthors(page);
  const authors = page.authors;
  authors.form.elements = {title: {value: "Hello", focus() {}}, body: {value: "A post"}};
  page.reloadPosts = () => { page.data.posting_xid = JSON.parse(store.raw).posting_xid; };
  page.pageMain = () => { store.rendered = true; };
  store.query = sql => {
    if (store.db) return store.db.prepare(sql).all();
    return sql.startsWith("SELECT access.value") ? [{value: page.data.posting_xid}] : [];
  };
  store.read = params => params[0] === rulesPath ? store.raw : store.child;
  page.cmd = async (command, params) => {
    calls.push([command, structuredClone(params)]);
    if (command === "fileGet") return store.read(params);
    if (command === "dbQuery") return store.query(params[0]);
    if (command === "xidResolve") return {name: params[0].split(".")[0], tld: "epix"};
    if (command === "wrapperConfirm") return store.confirm;
    if (command === "fileRules") return store.allowed ? {merge_files: {"posts.json": {class: "epix-orset-1"}}} : {};
    if (command === "fileWrite") store.raw = Buffer.from(params[1], "base64").toString();
    if (command === "recordSign") {
      if (store.switchDevice) page.site_info = {...page.site_info, auth_address: "device2"};
      return {...params[0], author: page.site_info.auth_address, sign: "signed", post_id: 42};
    }
    if (command === "sitePublish" && store.fail) throw new Error("signing unavailable");
    return "ok";
  };
  authors.refresh();
  return {page, authors, store, calls};
}

test("owner authorizes only a post merge file and can rotate or revoke without changing comment rules", async () => {
  const {authors, store, calls} = fixture(true);
  await authors.configure("alice.epix");
  const signed = JSON.parse(store.raw);
  assert.equal(signed.posting_xid, "alice.epix");
  assert.deepEqual(signed.user_contents.permissions, {
    "alice.epix": {merge_files: {"posts.json": {class: "epix-orset-1", max_size: 3000000}}}
  });
  assert.deepEqual(calls.at(-1), ["sitePublish", {inner_path: rulesPath, privatekey: "stored"}]);
  await authors.configure("beth.epix");
  assert.deepEqual(Object.keys(JSON.parse(store.raw).user_contents.permissions), ["beth.epix"]);
  await authors.configure(null);
  assert.deepEqual(JSON.parse(store.raw), JSON.parse(rules));
});

test("reader, malformed path, rejected confirmation, bans and missing chain verification never grant access", async () => {
  const reader = fixture();
  await reader.authors.configure("alice.epix");
  assert.deepEqual(reader.calls, []);
  const {authors, store, calls} = fixture(true);
  for (const bad of ["", "../alice.epix", "alice-.epix", "alice@xid.epix"]) await authors.configure(bad);
  store.confirm = false;
  await authors.configure("alice.epix");
  store.confirm = true;
  for (const key of ["alice.epix", "alice@xid.epix"]) {
    const manifest = JSON.parse(rules);
    manifest.user_contents.permissions[key] = false;
    store.raw = JSON.stringify(manifest);
    await authors.configure("alice.epix");
  }
  store.raw = '{"user_contents":{"permissions":{}}}';
  await authors.configure("alice.epix");
  assert.ok(!calls.some(([cmd]) => cmd === "fileWrite"));
});

test("a rejected signature restores the previous include byte for byte", async () => {
  const {authors, store, page} = fixture(true);
  store.fail = true;
  await authors.configure("alice.epix");
  assert.equal(store.raw, rules);
  assert.equal(page.data.posting_xid, null);
  assert.match(authors.controls.querySelector("output").textContent, /signing unavailable/);
});

test("linked devices author independent records with no root write or site key", async () => {
  const nonces = new Set();
  for (const device of ["device1", "device2"]) {
    const {page, authors, calls, store} = fixture();
    page.site_info.auth_address = device;
    assert.equal(authors.controls.hidden, true);
    assert.equal(authors.open.hidden, false);
    authors.open.onclick();
    await authors.submit();
    assert.equal(store.rendered, true);
    const path = "data/users/alice.epix/";
    assert.deepEqual(calls.map(([cmd]) => cmd), ["fileRules", "recordSign", "fileWrite", "sitePublish"]);
    assert.equal(calls[1][1][1], path + "posts.json");
    assert.equal(calls[2][1][0], path + "posts.json");
    assert.deepEqual(calls[3][1], {inner_path: path + "content.json"});
    const data = JSON.parse(store.raw);
    assert.equal(data.record_format, "epix-orset-1");
    assert.equal(data.post[0].author, device);
    assert.equal(data.post[0].title, "Hello");
    nonces.add(data.post[0].nonce);
  }
  assert.equal(nonces.size, 2);
});

test("identity changes or revoked rules stop writes and keep the draft open", async () => {
  for (const reason of ["stale", "switched", "unlinked"]) {
    const {page, authors, calls, store} = fixture();
    authors.open.onclick();
    if (reason === "stale") store.allowed = false;
    if (reason === "switched") store.switchDevice = true;
    if (reason === "unlinked") page.site_info.cert_user_id = "other@xid.epix";
    await authors.submit();
    assert.equal(authors.form.hidden, false);
    assert.ok(!calls.some(([cmd]) => cmd === "fileWrite"));
  }
});

test("failed publish retry supersedes the same post even after a draft edit", async () => {
  const {authors, store, calls} = fixture();
  authors.open.onclick();
  store.fail = true;
  await authors.submit();
  assert.equal(authors.form.hidden, false);
  authors.form.elements.body.value = "Updated";
  store.fail = false;
  await authors.submit();
  assert.equal(authors.form.hidden, true);
  const [a, b] = calls.filter(([cmd]) => cmd === "recordSign").map(([, params]) => params[0]);
  assert.equal(a.nonce, b.nonce);
  assert.equal(a.date_added, b.date_added);
  assert.equal(b.supersedes, a.clock);
  assert.equal(b.body, "Updated");
});

function blogDb(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("CREATE TABLE json (json_id INTEGER PRIMARY KEY, directory TEXT, file_name TEXT);" +
    "CREATE TABLE keyvalue (json_id INTEGER, key TEXT, value TEXT)");
  for (const [name, table] of Object.entries(schema.tables)) {
    db.exec("CREATE TABLE " + name + " (" + table.cols.map(col => col.join(" ")).join(",") + ")");
    for (const index of table.indexes || []) db.exec(index);
  }
  return db;
}

test("lists, permalinks and feeds filter by the signed directory and give legacy IDs precedence", t => {
  const db = blogDb(t);
  db.exec(`
    INSERT INTO json VALUES (1, '', 'data.json'), (2, 'users', 'content.json'),
     (3, 'users/alice.epix', 'posts.json'), (4, 'users/mallory.epix', 'posts.json');
    INSERT INTO keyvalue VALUES (2, 'posting_xid','alice.epix'), (4,'posting_xid','mallory.epix');
    INSERT INTO post VALUES (1,'Owner','body',5,1);
    INSERT INTO xid_post VALUES (1,'Collision','body',7,3), (2,'Allowed','body',6,3), (3,'Other','body',8,4);
    INSERT INTO comment VALUES (1,2,'allowed',1,3), (2,3,'hidden',1,4);
  `);
  const titles = () => db.prepare(schema.feeds.Posts).all().map(row => row.title).sort();
  assert.deepEqual(titles(), ["Allowed", "Owner"]);
  assert.equal(db.prepare(schema.feeds.Comments).all().length, 1);
  const {page} = fixture();
  const queries = [];
  page.cmd = (cmd, [query]) => { if (cmd === "dbQuery") queries.push(query); };
  page.page = 1;
  Object.getPrototypeOf(page).pageMain.call(page);
  page.post_id = 3;
  page.pagePost();
  assert.deepEqual(db.prepare(queries[0]).all().map(row => row.title), ["Allowed", "Owner"]);
  assert.deepEqual(db.prepare(queries[1]).all(), []);
  db.exec("DELETE FROM keyvalue WHERE json_id=2");
  assert.deepEqual(titles(), ["Owner"]);
  assert.deepEqual(db.prepare(schema.feeds.Comments).all(), []);
});

// A new reader can index the owner's signed snapshot without any of the
// former author's files. Use the actual schema routes for that include.
function indexRules(db, manifest) {
  db.exec("DELETE FROM keyvalue WHERE json_id=2");
  db.prepare("INSERT INTO keyvalue VALUES (2, 'posting_xid', ?)").run(manifest.posting_xid || null);
  for (const {node, table} of schema.maps["users/content\\.json$"].to_table) {
    const cols = schema.tables[table].cols.map(([key]) => key);
    db.exec("DELETE FROM " + table);
    const insert = db.prepare("INSERT INTO " + table + " VALUES (" + cols.map(() => "?").join(",") + ")");
    for (const row of manifest[node] || []) insert.run(...cols.map(key => key === "json_id" ? 2 : row[key]));
  }
}

async function publishedBlog(t) {
  const state = fixture(true);
  const {authors, store} = state;
  await authors.configure("alice.epix");
  const db = store.db = blogDb(t);
  db.exec(`
    INSERT INTO json VALUES (1, '', 'data.json'), (2, 'users', 'content.json'),
      (3, 'users/alice.epix', 'posts.json'), (4, 'users/alice.epix', 'content.json'),
      (5, 'users/alice.epix', 'comments.json'), (6, 'users/alice.epix', 'data.json'),
      (7, 'users/reader.epix', 'content.json'), (8, 'users/reader.epix', 'comments.json'),
      (9, 'users/reader.epix', 'data.json');
    INSERT INTO keyvalue VALUES (4,'cert_user_id','alice@xid.epix'), (7,'cert_user_id','reader@xid.epix');
    INSERT INTO post VALUES (1,'Owner','body',5,1);
    INSERT INTO xid_post VALUES (1,'Collision','bad',7,3), (2,'Entry','Original',6,3);
    INSERT INTO comment VALUES (101,2,'Reply',8,6), (102,1,'Earlier',7,6), (101,2,'Reader',9,9);
    INSERT INTO comment_record VALUES (101,5), (102,5), (101,8);
  `);
  indexRules(db, JSON.parse(store.raw));
  store.child = JSON.stringify({files_merged: {"posts.json": {}, "comments.json": {}}});
  return {...state, db};
}

function assertThread(db) {
  const entries = db.prepare(schema.feeds.Posts).all().sort((a, b) => a.event_uri - b.event_uri);
  assert.deepEqual(entries.map(p => [p.title, p.body, p.url]), [
    ["Owner", "body", "?Post:1"], ["Entry", "Original", "?Post:2"]
  ]);
  const replies = db.prepare(schema.feeds.Comments).all().sort((a, b) => a.date_added - b.date_added);
  assert.deepEqual(replies.map(c => [c.body, c.url]), [
    ["alice@xid.epix: Earlier", "?Post:1#Comments"], ["alice@xid.epix: Reply", "?Post:2#Comments"],
    ["reader@xid.epix: Reader", "?Post:2#Comments"]
  ]);
}

for (const next of [null, "beth.epix"]) {
  test("published entries and both sides of threads survive " + (next ? "replacement" : "removal"), async t => {
    const {authors, store, page, db} = await publishedBlog(t);
    assertThread(db);
    await authors.configure(next);
    const manifest = JSON.parse(store.raw);
    assert.equal(manifest.user_contents.permissions["alice.epix"], undefined);
    assert.equal(manifest.posting_xid ?? null, next);
    assert.equal(manifest.archived_posts.length, 1);
    assert.equal(manifest.archived_comments.length, 2);
    assert.equal(authors.canPost(), false);
    indexRules(db, manifest);
    db.exec("INSERT INTO xid_post VALUES (3,'Backdated','bad',1,3)");
    assertThread(db);
    db.exec("DELETE FROM xid_post; DELETE FROM comment WHERE json_id=6; DELETE FROM comment_record WHERE json_id=5;" +
      "DELETE FROM json WHERE directory='users/alice.epix'");
    assertThread(db);
    const queries = [];
    page.cmd = (cmd, [query]) => { if (cmd === "dbQuery") queries.push(query); };
    page.page = 1;
    Blog.prototype.pageMain.call(page);
    page.post_id = 2;
    page.pagePost();
    const entry = db.prepare(queries[0]).get();
    assert.equal(entry.comments, 2);
    assert.equal(entry.posting_xid, "alice.epix");
    assert.equal(db.prepare(queries[1]).get().body, "Original");
  });
}

test("an unrelated new comment, an edit and a deletion take effect per directory and comment ID", async t => {
  const {authors, store, db} = await publishedBlog(t);
  await authors.configure(null);
  indexRules(db, JSON.parse(store.raw));
  db.exec("DELETE FROM comment WHERE json_id=6; DELETE FROM comment_record WHERE json_id=5;" +
    "INSERT INTO comment_record VALUES (103,5); INSERT INTO comment VALUES (103,2,'New',10,6)");
  const bodies = () => db.prepare(schema.feeds.Comments).all().map(c => c.body).sort();
  assert.equal(bodies().length, 4);
  // 101 has a newer live version. 102 was deleted, so only its raw ID remains.
  db.exec("INSERT INTO comment_record VALUES (101,5), (102,5); INSERT INTO comment VALUES (101,2,'Edited',8,6)");
  assert.deepEqual(bodies(), ["alice@xid.epix: Edited", "alice@xid.epix: New", "reader@xid.epix: Reader"]);
  await authors.configure("alice.epix");
  indexRules(db, JSON.parse(store.raw));
  db.exec("UPDATE xid_post SET body='Overwrite' WHERE post_id=2; INSERT INTO xid_post VALUES (4,'Later','Second',12,3)");
  await authors.configure(null);
  indexRules(db, JSON.parse(store.raw));
  db.exec("DELETE FROM comment WHERE json_id=6; DELETE FROM comment_record WHERE json_id=5");
  assert.deepEqual(bodies(), ["alice@xid.epix: Edited", "alice@xid.epix: New", "reader@xid.epix: Reader"]);
  assert.deepEqual(db.prepare(schema.feeds.Posts).all().map(p => p.body).sort(), ["Original", "Second", "body"]);
});

test("a missing declared file, stale grant or failed index read leaves signed rules untouched", async t => {
  const {authors, store, db, calls} = await publishedBlog(t);
  const original = store.raw;
  calls.length = 0;
  db.exec("DELETE FROM xid_post; DELETE FROM json WHERE file_name='posts.json'");
  await authors.configure(null);
  db.exec("INSERT INTO json VALUES (3,'users/alice.epix','posts.json'); UPDATE keyvalue SET value='beth.epix' WHERE json_id=2");
  await authors.configure(null);
  db.exec("UPDATE keyvalue SET value='alice.epix' WHERE json_id=2; DROP TABLE comment");
  await authors.configure("beth.epix");
  assert.equal(store.raw, original);
  assert.ok(!calls.some(([cmd]) => cmd === "fileWrite"));
});

test("a snapshot too large to transfer stops before the first write, including escaped Unicode", async t => {
  const {authors, store, db, calls} = await publishedBlog(t);
  const original = store.raw;
  calls.length = 0;
  db.prepare("UPDATE xid_post SET body=? WHERE post_id=2").run("🌍".repeat(700000));
  await authors.configure(null);
  assert.match(authors.controls.querySelector("output").textContent, /too large/);
  assert.equal(store.raw, original);
  assert.ok(!calls.some(([cmd]) => cmd === "fileWrite"));
});
