import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

async function loadWorkspaceLogic() {
  const { outputFiles } = await build({
    stdin: {
      contents:
        'export { applyWorkspaceEdits } from "./resolve-workspace-edit-content"; export { stashWorkspaceWriteCheckpoint, restoreWorkspaceWriteCheckpoint } from "./workspace-write-checkpoint";',
      resolveDir: fileURLToPath(new URL("./", import.meta.url)),
    },
    tsconfig: fileURLToPath(new URL("../../tsconfig.json", import.meta.url)),
    bundle: true,
    write: false,
    format: "esm",
  });
  return import(
    `data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString("base64")}`
  );
}

const { applyWorkspaceEdits, restoreWorkspaceWriteCheckpoint, stashWorkspaceWriteCheckpoint } =
  await loadWorkspaceLogic();
const version = (value) => createHash("sha256").update(value).digest("hex");

test("the shared Accept path sends a single project-bound batch with the disk version of each item", async () => {
  const submitted = [];
  const api = {
    async readWorkspaceTextFile(path, root) {
      assert.equal(root, "/project-a");
      return path === "old.txt"
        ? { ok: true, text: "before", version: version("before") }
        : { ok: false, missing: true };
    },
    async workspaceApplyWriteFence(items, root) {
      submitted.push({ items, root });
      return { ok: false, error: "工作区已切换" };
    },
  };
  const result = await applyWorkspaceEdits(api, "/project-a", [
    { path: "./old.txt", content: "" },
    { path: "new.txt", content: "new" },
  ]);
  assert.equal(result.ok, false);
  assert.deepEqual(submitted, [
    {
      root: "/project-a",
      items: [
        {
          path: "old.txt",
          content: "",
          expectedFingerprint: version("before"),
          expectMissing: false,
        },
        { path: "new.txt", content: "new", expectedFingerprint: undefined, expectMissing: true },
      ],
    },
  ]);
});

test("a bad baseline prevents the entire Accept operation from reaching the write endpoint", async () => {
  const api = {
    async readWorkspaceTextFile(path) {
      return path === "bad.txt"
        ? { ok: true, text: "truncated", truncated: true }
        : { ok: false, missing: true };
    },
    async workspaceApplyWriteFence() {
      assert.fail("an invalid baseline must not produce a write");
    },
  };
  const result = await applyWorkspaceEdits(api, "/project-a", [
    { path: "good.txt", content: "new" },
    { path: "bad.txt", content: "new" },
  ]);
  assert.equal(result.ok, false);
});

test("undo preserves an intervening user edit and never borrows a checkpoint from another project", async () => {
  const path = "same.txt";
  const root = "/project-b";
  stashWorkspaceWriteCheckpoint(path, "baseline A", "/project-a", { version: version("agent A") });
  stashWorkspaceWriteCheckpoint(path, "baseline B", root, { version: version("agent B") });
  let content = "user change";
  let written = 0;
  const api = {
    async readWorkspaceTextFile(path, workspaceRoot) {
      assert.equal(workspaceRoot, root);
      return { ok: true, text: content, version: version(content) };
    },
    async workspaceApplyWriteFence(items, workspaceRoot) {
      assert.equal(workspaceRoot, root);
      assert.equal(items[0].expectedFingerprint, version(content));
      content = items[0].content;
      written++;
      return { ok: true };
    },
  };
  assert.equal((await restoreWorkspaceWriteCheckpoint(api, root, path)).ok, false);
  assert.equal(written, 0);
  stashWorkspaceWriteCheckpoint(path, "user change", root, {
    previousVersion: version("user change"),
    version: version("next agent write"),
  });
  content = "next agent write";
  assert.equal((await restoreWorkspaceWriteCheckpoint(api, root, path)).ok, true);
  assert.equal(content, "user change");
  assert.equal(written, 1);
});
