"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { createBrowserPersonalData } = require("../../browser-personal-data");
const { personalDataFixture: fixture } = require("../support/browser-personal-data");

const contact = { fullName: "Test Contact", organization: "Local Fixture", addressLine1: "123 Test Street", addressLine2: "", city: "Test City", region: "Test Region", postalCode: "12345", country: "US", email: "contact@example.test", phone: "123456789" };

test("password and contact persistence uses the OS encryption boundary and metadata does not return secrets", t => {
  const { store, filePath, reopen } = fixture(t);
  store.savePassword({ origin: "https://example.test/sign-in", username: "fixture-user", password: "fixture-secret-password" });
  store.saveContact(contact);
  const disk = fs.readFileSync(filePath, "utf8");
  for (const secret of ["fixture-secret-password", "fixture-user", "123 Test Street", "contact@example.test"]) assert.equal(disk.includes(secret), false);
  const reloaded = reopen();
  const summary = reloaded.listPasswords();
  assert.equal(summary.available, true);
  assert.deepEqual(Object.keys(summary.items[0]).sort(), ["id", "origin", "username"]);
  assert.equal(summary.items[0].origin, "https://example.test");
  assert.equal(reloaded.getPassword({ id: summary.items[0].id }).password, "fixture-secret-password");
  assert.equal(reloaded.listContacts()[0].addressLine1, contact.addressLine1);
});

test("password editing, duplicate identities, exact origin fill and deletion remain consistent after reopening", t => {
  const { store, reopen } = fixture(t);
  store.savePassword({ origin: "https://example.test", username: "user", password: "first" });
  const { id } = store.listPasswords().items[0];
  store.savePassword({ id, origin: "https://example.test", username: "user", password: "updated" });
  assert.equal(reopen().passwordForFill(id, "https://example.test").password, "updated");
  assert.throws(() => store.passwordForFill(id, "http://example.test"), /current website/);
  assert.throws(() => store.passwordForFill(id, "https://example.test.evil.test"), /current website/);
  assert.throws(() => store.savePassword({ origin: "https://example.test/page", username: "user", password: "duplicate" }), /already exists/);
  assert.throws(() => store.savePassword({ origin: "https://user:password@example.test", username: "user", password: "x" }), /without URL credentials/);
  assert.throws(() => store.savePassword({ origin: "ftp://audit.invalid", username: "user", password: "x" }), /HTTP or HTTPS/);
  assert.throws(() => store.savePassword({ origin: "not-a-valid-url", username: "user", password: "x" }), /valid HTTP or HTTPS/);
  store.removePassword({ id });
  assert.deepEqual(reopen().listPasswords().items, []);
  assert.throws(() => store.getPassword({ id }), /no longer exists/);
});

test("each operation requires one fresh authorization, including a fill selected after revocation", t => {
  let allowed = true;
  let probes = 0;
  const { store, filePath } = fixture(t, { isEncryptionAvailable() { probes++; return allowed; } });
  const once = operation => {
    probes = 0;
    try { return operation(); } finally { assert.equal(probes, 1); }
  };
  const origin = "https://example.test";
  once(() => store.savePassword({ origin, username: "fixture", password: "first" }));
  const { id } = once(() => store.listPasswords()).items[0];
  once(() => store.savePassword({ id, origin, username: "fixture", password: "second" }));
  once(() => store.saveContact(contact));
  const { id: contactId } = once(() => store.autofillChoices("https://example.test", { contact: true }).contacts)[0];
  assert.equal(once(() => store.autofillChoices(origin, { password: true }).passwords)[0].id, id);
  const baseline = fs.readFileSync(filePath, "utf8");
  allowed = false;
  for (const operation of [
    () => store.passwordForFill(id, origin), () => store.contactForFill(contactId),
    () => store.getPassword({ id }), () => store.removePassword({ id }),
    () => store.setAutofillSettings({ contactAutofillEnabled: false }),
    () => store.savePassword({ id, origin, username: "fixture", password: "denied" }),
  ]) assert.throws(() => once(operation), /secure storage is unavailable/);
  assert.deepEqual(once(() => store.autofillChoices(origin, { password: true }).passwords), []);
  assert.deepEqual(once(() => store.autofillChoices("https://example.test", { contact: true }).contacts), []);
  assert.equal(fs.readFileSync(filePath, "utf8"), baseline);
  allowed = true;
  assert.equal(once(() => store.passwordForFill(id, origin)).password, "second");
  assert.equal(once(() => store.contactForFill(contactId)).fullName, contact.fullName);
  assert.deepEqual(once(() => store.setAutofillSettings({ contactAutofillEnabled: false })), {
    available: true, passwordAutofillEnabled: true, contactAutofillEnabled: false,
  });
  const { undoToken } = once(() => store.removePassword({ id }));
  assert.equal(once(() => store.undoRemovePassword({ token: undoToken })).id, id);
});

test("a password change matches only one exact-origin account with a single authorization", t => {
  let probes = 0, allowed = true;
  const { store, filePath, reopen } = fixture(t, { isEncryptionAvailable() { probes++; return allowed; } });
  const origin = "https://example.test";
  const change = { origin, username: "", oldPassword: "first", password: "next" };
  assert.deepEqual(store.preparePasswordSave(change), { origin, username: "", revision: 0 });
  assert.equal(probes, 0);
  store.savePassword({ origin, username: "one", password: "first", note: "private note" });
  store.savePassword({ origin, username: "two", password: "second" });
  store.savePassword({ origin: "https://other.test", username: "one", password: "first" });
  const account = store.listPasswords().items[0];
  const browser = reopen();
  probes = 0;
  const prompt = browser.preparePasswordSave(change);
  assert.equal(probes, 1);
  assert.deepEqual(prompt, { id: account.id, origin, username: "one", revision: 0 });
  assert.equal(browser.preparePasswordSave({ ...change, password: "first" }), null);
  assert.equal(probes, 2);
  allowed = false;
  const before = fs.readFileSync(filePath);
  assert.throws(() => browser.confirmPasswordSave(prompt, change.password), /secure storage is unavailable/);
  assert.equal(browser.preparePasswordSave(change), null);
  assert.equal(probes, 4);
  assert.deepEqual(fs.readFileSync(filePath), before);
  allowed = true;
  const retry = browser.preparePasswordSave(change);
  assert.equal(browser.confirmPasswordSave(retry, change.password), true);
  assert.equal(probes, 6);
  assert.equal(browser.confirmPasswordSave(retry, "late"), false);
  assert.deepEqual(reopen().getPassword(account), { ...account, password: "next", note: "private note" });
  browser.savePassword({ origin, username: "another", password: "next" });
  const ambiguous = browser.preparePasswordSave({ ...change, oldPassword: "next", password: "replacement" });
  assert.equal(ambiguous.id, undefined);
  assert.equal(ambiguous.username, "");
});

test("stale password confirmations cannot revert edits or outlive autofill revocation", t => {
  const { store } = fixture(t);
  const account = { origin: "https://example.test", username: "fixture", password: "first" };
  store.savePassword(account);
  const change = { ...account, password: "replacement" };
  const editing = store.preparePasswordSave(change);
  store.savePassword({ ...account, id: editing.id, password: "edited elsewhere" });
  assert.equal(store.confirmPasswordSave(editing, change.password), false);
  const revoking = store.preparePasswordSave(change);
  store.setAutofillSettings({ passwordAutofillEnabled: false });
  assert.equal(store.preparePasswordSave(change), null);
  store.setAutofillSettings({ passwordAutofillEnabled: true });
  assert.equal(store.confirmPasswordSave(revoking, change.password), false);
  assert.equal(store.getPassword(editing).password, "edited elsewhere");
  const retry = store.preparePasswordSave(change);
  store.saveContact(contact);
  assert.equal(store.confirmPasswordSave(retry, change.password), true);
  assert.equal(store.getPassword(editing).password, change.password);
});

test("only changes to the selected kind expire autofill choices without reopening secure storage", t => {
  let probes = 0;
  const { store } = fixture(t, { isEncryptionAvailable() { probes++; return true; } });
  const origin = "https://example.test";
  store.savePassword({ origin, username: "fixture", password: "initial" });
  store.saveContact(contact);
  const menu = store.autofillChoices(origin, { password: true, contact: true });
  const before = probes;
  const initial = store.captureAutofillRevision();
  assert.equal(initial("password"), true);
  assert.equal(initial("contact"), true);
  assert.equal(probes, before);

  store.saveContact({ ...contact, id: menu.contacts[0].id, city: "New city" });
  assert.equal(initial("contact"), false);
  assert.equal(initial("password"), true);
  const edited = store.captureAutofillRevision();
  store.savePassword({ id: menu.passwords[0].id, origin, username: "fixture", password: "updated" });
  assert.equal(edited("password"), false);
  assert.equal(edited("contact"), true);

  const enabled = store.captureAutofillRevision();
  store.setAutofillSettings({ passwordAutofillEnabled: false, contactAutofillEnabled: false });
  store.setAutofillSettings({ passwordAutofillEnabled: true, contactAutofillEnabled: true });
  const authorized = probes;
  assert.equal(enabled("password"), false);
  assert.equal(enabled("contact"), false);
  assert.equal(probes, authorized);
  assert.equal(store.contactForFill(menu.contacts[0].id).city, "New city");
  assert.equal(store.passwordForFill(menu.passwords[0].id, origin).password, "updated");
  assert.equal(probes, authorized + 2);
});

test("one secure snapshot serves both menu sections without authorizing a later fill", t => {
  let allowed = true;
  let probes = 0;
  const { store, reopen } = fixture(t, { isEncryptionAvailable() { probes++; return allowed; } });
  const origin = "https://example.test";
  const both = { password: true, contact: true };
  const empty = { passwords: [], contacts: [] };
  assert.deepEqual(store.autofillChoices(origin, both), empty);
  assert.equal(probes, 0);
  store.savePassword({ origin, username: "local", password: "secret", note: "private" });
  store.savePassword({ origin: "https://other.test", username: "other", password: "other-secret" });
  probes = 0;
  assert.deepEqual(store.autofillChoices(origin, { contact: true }), empty);
  assert.equal(probes, 0);
  store.saveContact(contact);
  const restored = reopen();
  probes = 0;
  assert.deepEqual(restored.autofillChoices(origin, {}), empty);
  assert.equal(probes, 0);
  const menu = restored.autofillChoices(origin, both);
  assert.equal(probes, 1);
  const passwordId = menu.passwords[0].id;
  const contactId = menu.contacts[0].id;
  assert.deepEqual(menu, {
    passwords: [{ id: passwordId, username: "local" }],
    contacts: [{ id: contactId, label: contact.fullName }],
  });
  allowed = false;
  assert.throws(() => restored.passwordForFill(passwordId, origin), /secure storage is unavailable/);
  assert.throws(() => restored.contactForFill(contactId), /secure storage is unavailable/);
  assert.deepEqual(restored.autofillChoices(origin, both), empty);
  assert.equal(probes, 4);
  allowed = true;
  restored.setAutofillSettings({ contactAutofillEnabled: false });
  assert.deepEqual(restored.autofillChoices(origin, both), { ...menu, contacts: [] });
  restored.setAutofillSettings({ passwordAutofillEnabled: false, contactAutofillEnabled: true });
  assert.deepEqual(restored.autofillChoices(origin, both), { ...menu, passwords: [] });
});

test("autofill choices and resolution consume the saved enable settings", t => {
  const { store, reopen } = fixture(t);
  store.savePassword({ origin: "https://example.test", username: "user", password: "secret" });
  store.saveContact(contact);
  const password = store.listPasswords().items[0];
  const savedContact = store.listContacts()[0];
  assert.equal(store.autofillChoices(password.origin, { password: true }).passwords.length, 1);
  assert.equal(store.autofillChoices("https://example.test", { contact: true }).contacts[0].label, contact.fullName);
  store.setAutofillSettings({ passwordAutofillEnabled: false, contactAutofillEnabled: false });
  assert.deepEqual(reopen().autofillChoices(password.origin, { password: true }).passwords, []);
  assert.deepEqual(store.autofillChoices("https://example.test", { contact: true }).contacts, []);
  assert.throws(() => store.passwordForFill(password.id, password.origin), /current website/);
  assert.throws(() => store.contactForFill(savedContact.id), /disabled/);
  store.setAutofillSettings({ contactAutofillEnabled: true });
  store.saveContact({ ...savedContact, city: "Updated City" });
  assert.equal(reopen().contactForFill(savedContact.id).city, "Updated City");
  store.removeContact({ id: savedContact.id });
  assert.deepEqual(reopen().listContacts(), []);
});

test("contact persistence rejects malformed non-empty emails on add and edit without mutating storage", t => {
  const { store, filePath, reopen } = fixture(t);
  store.saveContact(contact);
  const existing = store.listContacts()[0];
  const baselineDisk = fs.readFileSync(filePath, "utf8");

  assert.throws(() => store.saveContact({ ...contact, id: "", fullName: "Bad Add", email: "not-an-email" }), /valid email address/);
  assert.throws(() => store.saveContact({ ...existing, email: "bad@host@double" }), /valid email address/);
  assert.equal(fs.readFileSync(filePath, "utf8"), baselineDisk);
  assert.equal(reopen().listContacts().length, 1);
  assert.equal(reopen().listContacts()[0].email, contact.email);

  // Empty email with another contact field remains allowed, and valid email saves normally.
  store.saveContact({ ...existing, email: "" });
  assert.equal(reopen().listContacts()[0].email, "");
  store.saveContact({ ...existing, email: "r59@example.invalid" });
  assert.equal(reopen().listContacts()[0].email, "r59@example.invalid");
});

test("empty contact cleanup and passive autofill queries skip every secure storage operation", t => {
  const calls = [];
  const { store, filePath } = fixture(t, {
    isEncryptionAvailable() { calls.push("probe"); return true; },
    getSelectedStorageBackend() { calls.push("backend"); return "keychain"; },
    encryptString() { calls.push("encrypt"); throw new Error("unexpected encryption"); },
    decryptString() { calls.push("decrypt"); throw new Error("unexpected decryption"); },
  });
  assert.equal(store.clearContacts({ since: Date.now() - 3600000 }), true);
  assert.equal(store.clearContacts(), true);
  assert.deepEqual(store.autofillChoices("https://example.test", { password: true }).passwords, []);
  assert.deepEqual(store.autofillChoices("https://example.test", { contact: true }).contacts, []);
  assert.equal(store.canClearContacts(), true);
  assert.deepEqual(calls, []);
  assert.equal(fs.existsSync(filePath), false);
  assert.equal(store.listPasswords().available, true, "explicit settings still check secure storage");
  assert.deepEqual(calls, ["probe", "backend"]);
});

test("contact settings use one authorized snapshot without reading password metadata", t => {
  let allowed = true;
  let probes = 0;
  const options = { includeSettings: true };
  const { store, filePath, reopen } = fixture(t, {
    isEncryptionAvailable() { probes++; return allowed; },
  });
  assert.deepEqual(store.listContacts(options), { available: true, contactAutofillEnabled: true, contacts: [] });
  assert.equal(probes, 1);
  assert.equal(fs.existsSync(filePath), false);
  store.savePassword({ origin: "https://unrelated.test", username: "private", password: "secret" });
  store.saveContact(contact);
  store.setAutofillSettings({ contactAutofillEnabled: false });
  const records = store.listContacts();
  const reopened = reopen();
  probes = 0;
  const result = reopened.listContacts(options);
  assert.deepEqual(result, { available: true, contactAutofillEnabled: false, contacts: records });
  assert.equal(probes, 1);
  result.contacts[0].fullName = "Do not mutate the store";
  allowed = false;
  assert.deepEqual(reopened.listContacts(options), { available: false, contactAutofillEnabled: false, contacts: [] });
  assert.equal(probes, 2);
  assert.throws(() => reopened.listContacts(), /secure storage is unavailable/);
  allowed = true;
  assert.deepEqual(reopened.listContacts(options).contacts, records);
  assert.equal(probes, 4);
});

test("permission to clear contacts is independent of records and never decrypts data just to render a summary", t => {
  let allowed = true;
  let probes = 0;
  const { store, filePath, reopen } = fixture(t, { isEncryptionAvailable() { probes++; return allowed; } });
  store.saveContact(contact);
  const original = fs.readFileSync(filePath);
  const protectedStore = reopen();
  probes = 0;
  assert.equal(protectedStore.canClearContacts(), true);
  assert.equal(probes, 0);
  allowed = false;
  assert.throws(() => protectedStore.clearContacts(), /secure storage is unavailable/);
  assert.equal(protectedStore.canClearContacts(), false);
  assert.deepEqual(fs.readFileSync(filePath), original);
  assert.equal(probes, 1);
  allowed = true;
  assert.equal(protectedStore.listContacts().length, 1);
  assert.equal(protectedStore.canClearContacts(), true);
  protectedStore.clearContacts();
  assert.deepEqual(protectedStore.listContacts(), []);
  assert.equal(protectedStore.canClearContacts(), true);
  assert.equal(createBrowserPersonalData({ filePath }).canClearContacts(), false);
});

test("platform storage refusal never falls back to plaintext or writes a replacement file", t => {
  const { store, filePath } = fixture(t, {
    isEncryptionAvailable() { throw new Error("denied by platform"); },
  });
  assert.equal(store.listPasswords().available, false);
  assert.equal(store.canClearContacts(), false);
  assert.throws(() => store.saveContact(contact), /secure storage is unavailable/);
  assert.equal(fs.existsSync(filePath), false);
});

test("unavailable or plaintext OS storage never writes a personal-data file", t => {
  for (const settings of [{ isEncryptionAvailable: () => false }, { getSelectedStorageBackend: () => "basic_text" }]) {
    const { store, filePath } = fixture(t, settings);
    assert.equal(store.listPasswords().available, false);
    assert.throws(() => store.savePassword({ origin: "https://example.test", username: "user", password: "secret" }), /secure storage is unavailable/);
    assert.throws(() => store.listContacts(), /secure storage is unavailable/);
    assert.deepEqual(store.listContacts({ includeSettings: true }), { available: false, contactAutofillEnabled: false, contacts: [] });
    assert.equal(fs.existsSync(filePath), false);
  }
});

test("malformed outer and decrypted records never include parser input in main process errors", t => {
  const marker = "LEAKCHK synthetic contact";
  for (const outer of [true, false]) {
    const { store, filePath } = fixture(t, { decryptString: () => marker });
    const original = outer ? marker : JSON.stringify({ version: 1, encrypted: "AQID" });
    fs.writeFileSync(filePath, original);
    for (const attempt of [() => store.listContacts(), () => store.clearContacts(), () => store.saveContact(contact)]) {
      assert.throws(attempt, { message: "Invalid browser personal data." });
      assert.equal(fs.readFileSync(filePath, "utf8"), original);
    }
  }
});

test("secure storage read or write failures keep the prior version and omit provider error text", t => {
  const marker = "LEAKCHK synthetic contact";
  const { store, filePath } = fixture(t);
  store.saveContact(contact);
  const original = fs.readFileSync(filePath);
  const contacts = store.listContacts();
  let fault = "read";
  const safeStorage = {
    isEncryptionAvailable: () => true,
    decryptString() {
      if (fault === "read") throw new Error(marker);
      return JSON.stringify({ contacts, passwords: [], contactAutofillEnabled: true, passwordAutofillEnabled: true });
    },
    encryptString() {
      if (fault === "empty") return Buffer.alloc(0);
      throw new Error(marker);
    },
  };
  const reloaded = createBrowserPersonalData({ filePath, safeStorage });
  const unavailable = { message: "The operating system's secure storage is unavailable." };
  assert.throws(() => reloaded.listContacts(), unavailable);
  fault = "write";
  const unchanged = reloaded.captureAutofillRevision();
  for (const mode of ["write", "empty"]) {
    fault = mode;
    assert.throws(() => reloaded.saveContact(contact), unavailable);
    assert.equal(unchanged("contact"), true);
    assert.deepEqual(reloaded.listContacts(), contacts);
    assert.deepEqual(fs.readFileSync(filePath), original);
  }
});

test("an unreadable encrypted store preserves the file and surfaces the error", t => {
  const { store, filePath } = fixture(t);
  const corrupt = JSON.stringify({ version: 1, encrypted: Buffer.from("invalid cipher").toString("base64") });
  fs.writeFileSync(filePath, corrupt);
  assert.throws(() => store.listPasswords());
  assert.throws(() => store.listContacts({ includeSettings: true }));
  assert.throws(() => store.saveContact(contact));
  assert.equal(fs.readFileSync(filePath, "utf8"), corrupt);
});

test("password notes round-trip through encryption, enforce 1000-char limits, stay out of metadata, and migrate legacy records", t => {
  const { store, filePath, reopen } = fixture(t);
  const multiline = "First line  \nSecond line with trailing space   \n\nFourth line";
  store.savePassword({ origin: "https://notes.test", username: "note-user", password: "note-password", note: multiline });
  const summary = store.listPasswords();
  assert.deepEqual(Object.keys(summary.items[0]).sort(), ["id", "origin", "username"]);
  const disk = fs.readFileSync(filePath, "utf8");
  assert.equal(disk.includes("First line"), false);
  assert.equal(disk.includes("note-password"), false);

  const id = summary.items[0].id;
  assert.equal(reopen().getPassword({ id }).note, multiline);
  assert.deepEqual(reopen().passwordForFill(id, "https://notes.test"), { username: "note-user", password: "note-password" });

  // Omitting note from background password updates preserves an existing user note.
  store.savePassword({ id, origin: "https://notes.test", username: "note-user", password: "rotated-password" });
  assert.equal(reopen().getPassword({ id }).note, multiline);

  // Max length 1000 succeeds; > 1000 and non-string reject without mutating storage.
  const exact1000 = "x".repeat(1000);
  store.savePassword({ id, origin: "https://notes.test", username: "note-user", password: "rotated-password", note: exact1000 });
  assert.equal(reopen().getPassword({ id }).note, exact1000);
  const beforeInvalid = fs.readFileSync(filePath, "utf8");
  assert.throws(() => store.savePassword({ id, origin: "https://notes.test", username: "note-user", password: "rotated-password", note: "x".repeat(1001) }), /1000 characters or fewer/);
  assert.throws(() => store.savePassword({ id, origin: "https://notes.test", username: "note-user", password: "rotated-password", note: 123 }), /must be text/);
  assert.equal(fs.readFileSync(filePath, "utf8"), beforeInvalid);

  // Clearing note to empty string persists, and legacy records without note default to "".
  store.savePassword({ id, origin: "https://notes.test", username: "note-user", password: "rotated-password", note: "" });
  assert.equal(reopen().getPassword({ id }).note, "");

  store.savePassword({ origin: "https://legacy.test", username: "legacy-user", password: "legacy-password" });
  const legacyId = store.listPasswords().items.find(item => item.origin === "https://legacy.test").id;
  assert.equal(reopen().getPassword({ id: legacyId }).note, "");
});

test("removed passwords can be undone in memory without disk tombstones or bypassing unknown-ID save validation", t => {
  const { store, filePath, reopen } = fixture(t);
  store.savePassword({ origin: "https://one.test", username: "u1", password: "p1", note: "keep note 1" });
  store.savePassword({ origin: "https://two.test", username: "u2", password: "p2", note: "keep note 2" });
  const items = store.listPasswords().items;
  const first = items.find(item => item.origin === "https://one.test");
  const second = items.find(item => item.origin === "https://two.test");

  const receipt1 = store.removePassword({ id: first.id });
  assert.equal(receipt1.id, first.id);
  assert.equal(typeof receipt1.undoToken, "string");
  assert.equal("password" in receipt1, false);
  assert.equal("note" in receipt1, false);
  assert.equal(fs.readFileSync(filePath, "utf8").includes("undoToken"), false);

  const receipt2 = store.removePassword({ id: second.id });
  assert.equal(reopen().listPasswords().items.length, 0);
  // savePassword still rejects unknown/deleted IDs directly.
  assert.throws(() => store.savePassword({ id: first.id, origin: "https://one.test", username: "u1", password: "p1" }), /no longer exists/);

  const restored1 = store.undoRemovePassword({ token: receipt1.undoToken });
  assert.equal(restored1.id, first.id);
  assert.equal(reopen().getPassword({ id: first.id }).password, "p1");
  assert.equal(reopen().getPassword({ id: first.id }).note, "keep note 1");

  const restored2 = store.undoRemovePassword({ token: receipt2.undoToken });
  assert.equal(restored2.id, second.id);
  assert.equal(reopen().getPassword({ id: second.id }).password, "p2");
  assert.equal(reopen().getPassword({ id: second.id }).note, "keep note 2");

  // Consumed stack throws cleanly on extra undo; duplicate identity blocks restore cleanly.
  assert.throws(() => store.undoRemovePassword(), /no removed password to restore/);
  const dupReceipt = store.removePassword({ id: first.id });
  store.savePassword({ origin: "https://one.test", username: "u1", password: "new-password" });
  assert.throws(() => store.undoRemovePassword({ token: dupReceipt.undoToken }), /already exists/);
});

test("contact choices expose non-empty recognizable labels for every single valid contact field", t => {
  const singleFields = [
    ["fullName", "Only Name"],
    ["organization", "Only Org"],
    ["addressLine1", "100 Street"],
    ["addressLine2", "Suite 200"],
    ["city", "Only City"],
    ["region", "CA"],
    ["postalCode", "94107"],
    ["country", "US"],
    ["email", "only@example.test"],
    ["phone", "555-0100"],
  ];
  for (const [field, value] of singleFields) {
    const { store, reopen } = fixture(t);
    store.saveContact({
      fullName: "", organization: "", addressLine1: "", addressLine2: "",
      city: "", region: "", postalCode: "", country: "", email: "", phone: "",
      [field]: value,
    });
    const choices = reopen().autofillChoices("https://example.test", { contact: true }).contacts;
    assert.equal(choices.length, 1);
    assert.equal(choices[0].label, value);
  }
});

test("editing a saved password keeps original origin immutable and allows unchanged save while enforcing same-origin duplicates", t => {
  const { store, reopen } = fixture(t);
  store.savePassword({ origin: "https://original.example", username: "alice", password: "secret-1", note: "note-1" });
  store.savePassword({ origin: "https://original.example", username: "bob", password: "secret-2", note: "note-2" });
  const original = store.listPasswords().items.find(item => item.username === "alice");

  // Unchanged save succeeds cleanly and retains ID, origin, username, password, note.
  store.savePassword({ id: original.id, origin: "https://original.example", username: "alice", password: "secret-1", note: "note-1" });
  const unchangedReload = reopen().getPassword({ id: original.id });
  assert.equal(unchangedReload.origin, "https://original.example");
  assert.equal(unchangedReload.username, "alice");
  assert.equal(unchangedReload.password, "secret-1");
  assert.equal(unchangedReload.note, "note-1");

  // Passing a mutated origin on edit preserves existing.origin and still validates duplicates against original.origin.
  store.savePassword({ id: original.id, origin: "https://mutated.example", username: "alice-renamed", password: "secret-1b", note: "note-1b" });
  const editedReload = reopen().getPassword({ id: original.id });
  assert.equal(editedReload.origin, "https://original.example");
  assert.equal(editedReload.username, "alice-renamed");
  assert.equal(editedReload.password, "secret-1b");
  assert.equal(editedReload.note, "note-1b");

  assert.throws(
    () => store.savePassword({ id: original.id, origin: "https://mutated.example", username: "bob", password: "secret-1b", note: "note-1b" }),
    /already exists/,
  );
  assert.equal(reopen().getPassword({ id: original.id }).username, "alice-renamed");
});
