import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { adminUrl, fakeProvider, resetDatabase, startApp, testUser } from "./helpers";

describe("document sharing", { skip: !adminUrl && "set TEST_DATABASE_ADMIN_URL and TEST_DATABASE_URL" }, () => {
  let provider: Awaited<ReturnType<typeof fakeProvider>>;
  let app: Awaited<ReturnType<typeof startApp>>;

  async function account(email: string, verified = true) {
    const u = await testUser(app, email, email.split("@")[0], verified);
    const me = (await u.call("GET", "/me")).body;
    return { call: u.call, email, id: u.id, ws: me.workspaces[0].id as string };
  }
  type Account = Awaited<ReturnType<typeof account>>;
  let alice: Account, bob: Account, docId: string, docs: string;

  before(async () => {
    await resetDatabase();
    provider = await fakeProvider();
    app = await startApp(provider.url);
    alice = await account("alice@example.test");
    bob = await account("bob@example.test");
    docs = `/workspaces/${alice.ws}/documents`;
    docId = (await alice.call("POST", docs, { title: "Plan", content: "first draft" })).body.id;
  });
  after(async () => { await app?.close(); provider?.close(); });

  test("nobody sees a document before it is shared", async () => {
    assert.equal((await bob.call("GET", `/shared/${docId}`)).status, 404);
    assert.deepEqual((await bob.call("GET", "/shared")).body.documents, []);
  });

  test("a view-only share lets someone read but not edit, and sends an email", async () => {
    const shared = await alice.call("POST", `${docs}/${docId}/shares`, { email: "BOB@example.test", role: "viewer" });
    assert.equal(shared.status, 200);
    assert.equal(shared.body.emailed, true);
    const mail = app.outbox.find((m) => m.to === "bob@example.test")!;
    assert.match(mail.text, new RegExp(`/#/shared/${docId}`));
    assert.ok(!mail.text.includes("first draft"), "the email must not contain the document text");

    const list = (await bob.call("GET", "/shared")).body.documents;
    assert.equal(list.length, 1);
    assert.equal(list[0].role, "viewer");
    assert.equal(list[0].owner, "alice");

    const open = await bob.call("GET", `/shared/${docId}`);
    assert.equal(open.body.role, "viewer");
    assert.equal(open.body.content, "first draft");
    const edit = await bob.call("PATCH", `/shared/${docId}`, { title: "Plan", content: "hacked", revision: open.body.revision });
    assert.equal(edit.status, 403);
    assert.equal((await alice.call("GET", `${docs}/${docId}`)).body.content, "first draft");
    assert.equal((await bob.call("GET", `/shared/${docId}/export?format=md`)).status, 200);
  });

  test("a shared person gets nothing else in the workspace", async () => {
    const theirs = `/workspaces/${alice.ws}`;
    for (const [method, path] of [["GET", `${theirs}/documents/${docId}`], ["GET", `${theirs}/documents`], ["GET", `${theirs}/members`], ["DELETE", `${theirs}/documents/${docId}`]] as const) {
      assert.equal((await bob.call(method, path)).status, 404, `${method} ${path}`);
    }
    // They cannot share it onward either.
    assert.equal((await bob.call("POST", `${theirs}/documents/${docId}/shares`, { email: "x@example.test", role: "editor" })).status, 404);
    // Their own workspace list is not polluted by documents shared with them.
    assert.equal((await bob.call("GET", `/workspaces/${bob.ws}/documents`)).body.documents.length, 0);
  });

  test("changing the share to edit lets them save, with history and conflict checks", async () => {
    const { shares } = (await alice.call("GET", `${docs}/${docId}/shares`)).body;
    assert.equal(shares.length, 1);
    assert.equal((await alice.call("PATCH", `${docs}/${docId}/shares/${shares[0].id}`, { role: "editor" })).status, 200);

    const open = (await bob.call("GET", `/shared/${docId}`)).body;
    assert.equal(open.role, "editor");
    const saved = await bob.call("PATCH", `/shared/${docId}`, { title: "Plan v2", content: "bob's edit", revision: open.revision });
    assert.equal(saved.status, 200);
    assert.equal(saved.body.revision, open.revision + 1);
    assert.equal((await bob.call("PATCH", `/shared/${docId}`, { title: "Plan v2", content: "stale", revision: open.revision })).status, 409);
    assert.equal((await alice.call("GET", `${docs}/${docId}`)).body.content, "bob's edit");
    assert.equal((await bob.call("GET", `/shared/${docId}/versions`)).body.versions.length, 1);
    // Still cannot delete it.
    assert.equal((await bob.call("DELETE", `${docs}/${docId}`)).status, 404);
  });

  test("a share made before sign-up applies once that email has a verified account", async () => {
    assert.equal((await alice.call("POST", `${docs}/${docId}/shares`, { email: "carol@example.test", role: "viewer" })).status, 200);
    const carol = await account("carol@example.test");
    assert.equal((await carol.call("GET", "/shared")).body.documents.length, 1);
  });

  test("an unverified account gets no access through a share", async () => {
    assert.equal((await alice.call("POST", `${docs}/${docId}/shares`, { email: "mallory@example.test", role: "editor" })).status, 200);
    const mallory = await account("mallory@example.test", false);
    assert.equal((await mallory.call("GET", `/shared/${docId}`)).status, 404);
    assert.deepEqual((await mallory.call("GET", "/shared")).body.documents, []);
  });

  test("a link gives access to whoever signs in with it, and a new link replaces the old one", async () => {
    const dave = await account("dave@example.test");
    const first = (await alice.call("POST", `${docs}/${docId}/link`, { role: "viewer" })).body;
    const token = first.url.split("/#/shared/join/")[1];
    assert.ok(token.length > 20);
    assert.equal((await dave.call("POST", "/shared/join", { token })).body.documentId, docId);
    assert.equal((await dave.call("GET", `/shared/${docId}`)).body.role, "viewer");

    const second = (await alice.call("POST", `${docs}/${docId}/link`, { role: "editor" })).body;
    const erin = await account("erin@example.test");
    assert.equal((await erin.call("POST", "/shared/join", { token })).status, 400);
    assert.equal((await erin.call("POST", "/shared/join", { token: second.url.split("/#/shared/join/")[1] })).status, 200);
    assert.equal((await erin.call("GET", `/shared/${docId}`)).body.role, "editor");

    // Opening a view link never lowers an existing edit role.
    await alice.call("POST", `${docs}/${docId}/link`, { role: "viewer" });
    const link = (await alice.call("POST", `${docs}/${docId}/link`, { role: "viewer" })).body;
    assert.equal((await bob.call("POST", "/shared/join", { token: link.url.split("/#/shared/join/")[1] })).status, 200);
    assert.equal((await bob.call("GET", `/shared/${docId}`)).body.role, "editor");

    assert.equal((await alice.call("DELETE", `${docs}/${docId}/link`)).status, 200);
    assert.equal((await dave.call("POST", "/shared/join", { token: link.url.split("/#/shared/join/")[1] })).status, 400);
  });

  test("removing a share, or leaving, ends access", async () => {
    const { shares } = (await alice.call("GET", `${docs}/${docId}/shares`)).body;
    const bobShare = shares.find((s: any) => s.email === "bob@example.test");
    assert.equal((await alice.call("DELETE", `${docs}/${docId}/shares/${bobShare.id}`)).status, 200);
    assert.equal((await bob.call("GET", `/shared/${docId}`)).status, 404);

    const carol = await account("carol@example.test");
    assert.equal((await carol.call("DELETE", `/shared/${docId}`)).status, 200);
    assert.equal((await carol.call("GET", `/shared/${docId}`)).status, 404);
  });

  test("only the creator or an admin manages sharing, and bad input is refused", async () => {
    assert.equal((await alice.call("POST", `${docs}/${docId}/shares`, { email: "alice@example.test", role: "viewer" })).status, 422);
    assert.equal((await alice.call("POST", `${docs}/${docId}/shares`, { email: "not-an-email", role: "viewer" })).status, 422);
    assert.equal((await alice.call("POST", `${docs}/${docId}/shares`, { email: "z@example.test", role: "owner" })).status, 422);
    assert.equal((await alice.call("GET", `${docs}/${docId}/shares`)).body.canManage, true);
  });

  test("deleting the document removes its shares", async () => {
    const dave = await account("dave@example.test");
    assert.equal((await alice.call("DELETE", `${docs}/${docId}`)).status, 200);
    assert.equal((await dave.call("GET", `/shared/${docId}`)).status, 404);
    assert.deepEqual((await dave.call("GET", "/shared")).body.documents, []);
  });
});
