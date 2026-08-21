import assert from "node:assert/strict";
import test from "node:test";

import {
  createUndoHistory,
  readPreviewCommand,
} from "../../src/components/mirror/previewCustomization.ts";

test("the mirror accepts only bounded preview commands", () => {
  assert.deepEqual(readPreviewCommand({ kind: "banner-visibility", visible: false }), {
    kind: "banner-visibility",
    visible: false,
  });
  assert.deepEqual(readPreviewCommand({ kind: "replace-text", from: "Buy now", to: "Explore" }), {
    kind: "replace-text",
    from: "Buy now",
    to: "Explore",
  });
  assert.equal(readPreviewCommand({ kind: "replace-text", from: "", to: "Anything" }), null);
  assert.equal(readPreviewCommand({ kind: "run-script", script: "alert(1)" }), null);
});

test("undo restores the latest change and reset restores the rest in reverse order", () => {
  const history = createUndoHistory();
  const state = ["original"];

  state.push("banner hidden");
  history.push(() => { state.pop(); });
  state.push("text changed");
  history.push(() => { state.pop(); });

  assert.equal(history.undo(), true);
  assert.deepEqual(state, ["original", "banner hidden"]);
  assert.equal(history.reset(), 1);
  assert.deepEqual(state, ["original"]);
  assert.equal(history.undo(), false);
  assert.equal(history.reset(), 0);
});
