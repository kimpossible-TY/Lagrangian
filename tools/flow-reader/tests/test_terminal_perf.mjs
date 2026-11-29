import test from "node:test";
import assert from "node:assert/strict";
import { deflateSync } from "node:zlib";
import { createHash } from "node:crypto";
import { PassThrough, Writable } from "node:stream";
import { AdaptiveQualityController, InputCoalescer, TerminalReader } from "../terminal/host.mjs";
import { EditorTransport } from "../terminal/editor-transport.mjs";
import { FrameMetrics } from "../terminal/metrics.mjs";
import { sixelSequence } from "../terminal/sixel.mjs";

// Control only this test process's timer callbacks; no browser or wall-clock
// sleeps are needed to assert the 6/12/250ms boundaries exactly.
function clock(t) {
  let time = 0;
  const timers = new Map();
  t.mock.method(Date, "now", () => time);
  t.mock.method(globalThis, "setTimeout", (callback, delay = 0) => {
    const timer = {};
    timers.set(timer, { callback, at: time + Math.max(0, delay) });
    return timer;
  });
  t.mock.method(globalThis, "clearTimeout", (timer) => timers.delete(timer));
  return {
    now: () => time,
    timers,
    async advance(ms) {
      const end = time + ms;
      for (;;) {
        const due = [...timers].filter(([, entry]) => entry.at <= end)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        const [timer, entry] = due;
        time = entry.at;
        timers.delete(timer);
        entry.callback();
        await new Promise(setImmediate);
      }
      time = end;
      await new Promise(setImmediate);
    },
  };
}

function readerFixture(t, timerClock, options = {}) {
  const calls = [];
  const focus = { editable: false, afterMove: null, afterWheel: null };
  const reader = new TerminalReader({ "cell-width": 10, "cell-height": 20, ...options }, {
    mouse: {
      move: async (x, y) => {
        calls.push(["move", x, y]);
        focus.afterMove?.();
      },
      wheel: async (_, delta) => {
        calls.push(["wheel", delta]);
        focus.afterWheel?.();
      },
      down: async () => calls.push(["down"]),
      up: async () => calls.push(["up"]),
    },
    keyboard: {
      press: async (value) => calls.push(["key", value]),
      insertText: async (value) => calls.push(["text", value]),
    },
    evaluate: async (_, action) => {
      calls.push(action ? ["action", action] : ["editable", focus.editable]);
      return action ? true : focus.editable;
    },
    setViewportSize: async () => calls.push(["resize"]),
  });
  reader.input.now = timerClock.now;
  reader.qualityController.now = timerClock.now;
  reader.bridge.source = async () => calls.push(["source"]);
  t.after(() => reader.stop());
  return { reader, calls, focus };
}

const key = (value) => ({ type: "key", value });
const mouse = (button, column = 1, row = 1, released = false) =>
  ({ type: "mouse", button, column, row, released });

test("injected transport enqueue preserves FIFO and returns a promise", async () => {
  const transport = { dimensions: () => [80, 24] };
  const reader = new TerminalReader({}, {}, transport);
  const calls = [];
  let release;
  const blocked = new Promise((resolve) => { release = resolve; });
  reader.enqueue(async () => { await blocked; calls.push("first"); });
  const result = reader.transportReader().enqueue(() => calls.push("second"));
  assert.equal(typeof result.then, "function");
  await new Promise(setImmediate);
  assert.deepEqual(calls, []);
  release();
  await result;
  assert.deepEqual(calls, ["first", "second"]);
  reader.stop();
});

test("transport interrupt keys stop immediately behind a blocked operation", async () => {
  class InheritedEditorTransport extends EditorTransport {}
  for (const value of ["\x03", "\x11"]) {
    const input = new PassThrough();
    const output = new PassThrough();
    const transport = new InheritedEditorTransport(input, output);
    const reader = new TerminalReader({}, { setViewportSize: async () => {} }, transport);
    const opening = transport.open(reader.transportReader());
    input.write(JSON.stringify({ version: 1, type: "resize", generation: 1,
      columns: 40, rows: 24, cellWidth: 10, cellHeight: 20, visible: true }) + "\n");
    const close = await opening;
    let release;
    const blocked = new Promise((resolve) => { release = resolve; });
    reader.enqueue(() => blocked);
    reader.input.pendingMove = { x: 1, y: 2 };
    input.write(JSON.stringify({ version: 1, type: "input", data: value }) + "\n");
    assert.equal(reader.stopped, true);
    assert.equal(reader.input.pendingMove, null);
    assert.equal(reader.outputAbort.signal.aborted, true);
    release();
    await reader.queue;
    close();
    input.destroy();
    output.destroy();
  }
});

test("overridden transport open retains FIFO for interrupts", async () => {
  class CustomTransport extends EditorTransport {
    async open(reader) {
      return reader.enqueue(() => reader.event(key("\x03")));
    }
  }
  const transport = new CustomTransport();
  const reader = new TerminalReader({}, {}, transport);
  let release;
  const blocked = new Promise((resolve) => { release = resolve; });
  const calls = [];
  reader.enqueue(async () => { await blocked; calls.push("browser"); });
  const opening = transport.open(reader.transportReader()).then(() => calls.push("interrupt"));
  await new Promise(setImmediate);
  assert.equal(reader.stopped, false);
  assert.deepEqual(calls, []);
  release();
  await opening;
  assert.equal(reader.stopped, true);
  assert.deepEqual(calls, ["browser", "interrupt"]);
});

test("slow browser moves do not block transport-queued collection or FIFO drag barriers", async (t) => {
  const timerClock = clock(t);
  const { reader, calls } = readerFixture(t, timerClock);
  let release;
  const blocked = new Promise((resolve) => { release = resolve; });
  t.after(release);
  const move = reader.page.mouse.move;
  reader.page.mouse.move = async (...point) => {
    await move(...point);
    if (point[0] === 5) await blocked;
  };
  // Both transports enqueue events this way, including a complete burst in
  // one input chunk. Collection must finish while the first move is held.
  for (let column = 1; column <= 10; column++)
    reader.enqueue(() => reader.event(mouse(32, column)));
  await reader.queue;
  assert.deepEqual(calls, [["move", 5, 10]]);
  assert.equal(reader.input.coalescedMoves, 9);
  assert.deepEqual(reader.input.pendingMove, { x: 95, y: 10 });
  await timerClock.advance(20);
  await reader.queue;
  assert.deepEqual(calls, [["move", 5, 10]], "delivery stays serialized while slow");
  reader.enqueue(() => reader.event(mouse(0, 11)));
  reader.enqueue(() => reader.event(mouse(32, 12)));
  reader.enqueue(() => reader.event(mouse(32, 13)));
  reader.enqueue(() => reader.event(mouse(0, 14, 1, true)));
  reader.enqueue(() => reader.event({ type: "paste", value: "after drag" }));
  reader.enqueue(() => reader.resize());
  await new Promise(setImmediate);
  assert.deepEqual(calls, [["move", 5, 10]], "down waits for earlier movement");
  release();
  await reader.queue;
  assert.deepEqual(calls, [
    ["move", 5, 10], ["move", 95, 10], ["move", 105, 10], ["down"],
    ["move", 125, 10], ["move", 135, 10], ["up"],
    ["text", "after drag"], ["resize"],
  ]);
});

test("slow keyboard scroll delivery allows queued j/j/j/k cancellation before a text barrier", async (t) => {
  const timerClock = clock(t);
  const { reader, calls, focus } = readerFixture(t, timerClock);
  let release;
  const blocked = new Promise((resolve) => { release = resolve; });
  t.after(release);
  const wheel = reader.page.mouse.wheel;
  reader.page.mouse.wheel = async (...args) => {
    await wheel(...args);
    if (calls.filter(([kind]) => kind === "wheel").length === 1) await blocked;
  };
  for (const value of ["j", "j", "j"])
    reader.enqueue(() => reader.event(key(value)));
  await reader.queue;
  await timerClock.advance(15);
  await reader.queue;
  assert.equal(reader.input.pendingWheelDelta, 160, "expired batch stays cancellable while delivery is slow");
  await reader.enqueue(() => reader.event(key("k")));
  assert.equal(reader.input.cancelledScrolls, 2);
  assert.equal(reader.input.directionReversals, 1);
  assert.equal(reader.input.pendingWheelDelta, -80);
  assert.deepEqual(calls.filter(([kind]) => kind === "wheel"), [["wheel", 80]]);
  focus.editable = true;
  const text = reader.enqueue(() => reader.event(key("k")));
  await timerClock.advance(20);
  assert.equal(calls.some(([kind]) => kind === "text"), false);
  release();
  await text;
  assert.deepEqual(calls.slice(-3), [["editable", true], ["wheel", -80], ["text", "k"]]);
});

test("in-flight pointer input lands before focus classification even without a pending batch", async (t) => {
  const timerClock = clock(t);
  for (const event of [mouse(32), mouse(65)]) {
    const { reader, calls, focus } = readerFixture(t, timerClock);
    let release;
    const blocked = new Promise((resolve) => { release = resolve; });
    t.after(release);
    const move = reader.page.mouse.move;
    reader.page.mouse.move = async (...point) => {
      await move(...point);
      await blocked;
      focus.editable = true;
    };
    await reader.enqueue(() => reader.event(event));
    const text = reader.enqueue(() => reader.event(key("j")));
    await timerClock.advance(20);
    assert.equal(calls.some(([kind]) => kind === "editable"), false);
    release();
    await text;
    assert.deepEqual(calls.slice(-2), [["editable", true], ["text", "j"]]);
    reader.stop();
  }
});

test("slow coordinate wheels retain targets, caps and reversal cancellation past the timer", async (t) => {
  const timerClock = clock(t);
  const { reader, calls } = readerFixture(t, timerClock);
  let release;
  const blocked = new Promise((resolve) => { release = resolve; });
  t.after(release);
  const wheel = reader.page.mouse.wheel;
  reader.page.mouse.wheel = async (...args) => {
    await wheel(...args);
    if (args[1] === 100) await blocked;
  };
  for (let index = 0; index < 10; index++)
    reader.enqueue(() => reader.event(mouse(65)));
  await reader.queue;
  await timerClock.advance(20);
  await reader.queue;
  assert.equal(reader.input.pendingWheelDelta, 600);
  await reader.enqueue(() => reader.event(mouse(64)));
  assert.equal(reader.input.cancelledScrolls, 9);
  assert.equal(reader.input.directionReversals, 1);
  await reader.enqueue(() => reader.event(mouse(65, 2)));
  await reader.enqueue(() => reader.event(mouse(65, 2)));
  assert.equal(reader.input.pendingWheelDelta, 200);
  const paste = reader.enqueue(() => reader.event({ type: "paste", value: "done" }));
  await new Promise(setImmediate);
  assert.deepEqual(calls, [["move", 5, 10], ["wheel", 100]]);
  release();
  await paste;
  assert.deepEqual(calls, [
    ["move", 5, 10], ["wheel", 100], ["move", 5, 10], ["wheel", -100],
    ["move", 15, 10], ["wheel", 200], ["text", "done"],
  ]);
});

test("stop cancels unsent delivery and timer callbacks behind a slow browser call", async (t) => {
  const timerClock = clock(t);
  const { reader, calls } = readerFixture(t, timerClock);
  let release;
  const blocked = new Promise((resolve) => { release = resolve; });
  t.after(release);
  const move = reader.page.mouse.move;
  reader.page.mouse.move = async (...point) => { await move(...point); await blocked; };
  await reader.enqueue(() => reader.event(mouse(32)));
  await reader.enqueue(() => reader.event(mouse(32, 2)));
  await timerClock.advance(20);
  // Switching kind seals the prior move for FIFO delivery, still behind the
  // blocked first move. Stop must cancel that sealed work as well as pending.
  await reader.enqueue(() => reader.event(mouse(65)));
  await reader.enqueue(() => reader.event(mouse(65)));
  reader.stop();
  release();
  await reader.input.delivery;
  await reader.queue;
  await timerClock.advance(1000);
  await reader.queue;
  assert.deepEqual(calls, [["move", 5, 10]]);
  assert.equal(reader.input.pendingMove, null);
  assert.equal(reader.input.pendingWheelSteps, 0);
  assert.equal(timerClock.timers.size, 0);
});

test("a rejected detached input reports an error and later FIFO input still works", async (t) => {
  const timerClock = clock(t);
  const { reader, calls } = readerFixture(t, timerClock);
  reader.page.mouse.move = async () => { throw new Error("move failed"); };
  await reader.enqueue(() => reader.event(mouse(32)));
  await reader.enqueue(() => reader.event({ type: "paste", value: "after failure" }));
  assert.equal(reader.message, "move failed");
  assert.deepEqual(calls, [["text", "after failure"]]);
});

test("pointer dispatches at 6ms and timer flushes only the latest coordinate", async (t) => {
  const timerClock = clock(t);
  const calls = [];
  const input = new InputCoalescer({
    now: timerClock.now,
    dispatch: async (...args) => calls.push(args),
  });
  t.after(() => input.clear());
  await input.move({ x: 1, y: 1 });
  await timerClock.advance(1);
  await input.move({ x: 2, y: 2 });
  await input.move({ x: 3, y: 3 });
  assert.equal(calls.length, 1, "intermediate moves do not reach page.mouse.move");
  await timerClock.advance(4);
  assert.equal(calls.length, 1);
  await timerClock.advance(1);
  assert.deepEqual(calls.at(-1), ["move", { x: 3, y: 3 }]);
  await timerClock.advance(6);
  await input.move({ x: 4, y: 4 });
  assert.deepEqual(calls.at(-1), ["move", { x: 4, y: 4 }]);
  assert.equal(input.coalescedMoves, 2);
  assert.equal(input.timer, null);
});

test("a timer already scheduled in the host queue cannot flush a newer batch", async (t) => {
  const timerClock = clock(t);
  const scheduled = [];
  const calls = [];
  const input = new InputCoalescer({
    now: timerClock.now,
    dispatch: async (...args) => calls.push(args),
    schedule: (action) => scheduled.push(action),
  });
  t.after(() => input.clear());
  await input.move({ x: 1, y: 1 });
  await input.move({ x: 2, y: 2 });
  await timerClock.advance(6);
  assert.equal(scheduled.length, 1);
  await input.flush();
  await input.move({ x: 3, y: 3 });
  await scheduled[0]();
  assert.equal(calls.length, 2);
  assert.deepEqual(input.pendingMove, { x: 3, y: 3 });
  input.clear();
  await timerClock.advance(6);
  assert.equal(calls.length, 2);
});

test("coalescing clamps scroll, cancels reversal, and flushes latest move", async () => {
  let time = 0;
  const calls = [];
  const input = new InputCoalescer({ now: () => time, dispatch: async (...args) => calls.push(args) });
  await input.move({ x: 1, y: 1 });
  time++;
  await input.move({ x: 2, y: 2 });
  await input.move({ x: 3, y: 3 });
  await input.flush();
  assert.deepEqual(calls.slice(0, 2), [["move", { x: 1, y: 1 }], ["move", { x: 3, y: 3 }]]);
  await input.wheel(100, null);
  for (let i = 0; i < 9; i++) await input.wheel(100, null);
  assert.equal(input.pendingWheelDelta, 600);
  await input.wheel(-80, null);
  assert.equal(input.cancelledScrolls, 9);
  assert.equal(input.directionReversals, 1);
  await input.flush();
  assert.deepEqual(calls.at(-1), ["wheel", { delta: -80, point: null }]);
  assert.equal(input.coalescedMoves, 2);
  input.clear();
});

test("queued scrolls retain their target across pointer and keyboard locations", async () => {
  const calls = [];
  const input = new InputCoalescer({ now: () => 0, dispatch: async (...args) => calls.push(args) });
  await input.wheel(100, { x: 1, y: 1 });
  await input.wheel(100, { x: 1, y: 1 });
  await input.wheel(100, { x: 2, y: 2 });
  await input.wheel(80, null);
  await input.flush();
  assert.deepEqual(calls, [
    ["wheel", { delta: 100, point: { x: 1, y: 1 } }],
    ["wheel", { delta: 100, point: { x: 1, y: 1 } }],
    ["wheel", { delta: 100, point: { x: 2, y: 2 } }],
    ["wheel", { delta: 80, point: null }],
  ]);
  input.clear();
});

test("mouse wheels preserve each target, cap both directions and cancel queued steps", async (t) => {
  const timerClock = clock(t);
  const { reader, calls } = readerFixture(t, timerClock);
  await reader.event(mouse(65));
  for (let index = 0; index < 9; index++) await reader.event(mouse(65));
  assert.equal(reader.input.pendingWheelDelta, 600);
  assert.equal(reader.input.pendingWheelSteps, 9);
  assert.deepEqual(calls, [["move", 5, 10], ["wheel", 100]]);
  await reader.event(mouse(64));
  assert.equal(reader.input.cancelledScrolls, 9);
  assert.equal(reader.input.directionReversals, 1);
  assert.equal(reader.input.pendingWheelDelta, -100);
  for (let index = 0; index < 8; index++) await reader.event(mouse(64));
  assert.equal(reader.input.pendingWheelDelta, -600);
  await timerClock.advance(11);
  assert.equal(calls.length, 2);
  await timerClock.advance(1);
  assert.deepEqual(calls.slice(-2), [["move", 5, 10], ["wheel", -600]]);
  assert.equal(reader.input.pendingWheelPoint, null);

  await reader.event(mouse(65, 1));
  await reader.event(mouse(64, 2));
  assert.deepEqual(calls.slice(-2), [["move", 5, 10], ["wheel", 100]],
    "switching target flushes the old target before accepting another direction");
  assert.equal(reader.input.directionReversals, 1);
  await reader.event(mouse(64, 2));
  assert.equal(reader.input.pendingWheelDelta, -200);
  await reader.event(key("j"));
  assert.deepEqual(calls.slice(-3), [["move", 15, 10], ["wheel", -200], ["editable", false]]);
  assert.equal(reader.input.pendingWheelPoint, null);
  assert.equal(reader.input.pendingWheelDelta, 80);
  await reader.input.flush();
  assert.deepEqual(calls.at(-1), ["wheel", 80]);
});

test("non-editable j/j/j then k cancels keyboard scroll without pre-classification flush", async (t) => {
  const timerClock = clock(t);
  const { reader, calls } = readerFixture(t, timerClock);
  for (const value of ["j", "j", "j"]) await reader.enqueue(() => reader.event(key(value)));
  assert.deepEqual(calls, [
    ["editable", false], ["wheel", 80], ["editable", false], ["editable", false],
  ]);
  assert.equal(reader.input.pendingWheelDelta, 160);
  await reader.enqueue(() => reader.event(key("k")));
  assert.equal(reader.input.cancelledScrolls, 2);
  assert.equal(reader.input.directionReversals, 1);
  assert.equal(reader.input.pendingWheelSteps, 1);
  assert.equal(reader.input.pendingWheelDelta, -80);
  assert.equal(calls.filter(([kind]) => kind === "wheel").length, 1);
  for (let index = 0; index < 10; index++) await reader.event(key("k"));
  assert.equal(reader.input.pendingWheelDelta, -600);
  await timerClock.advance(12);
  await reader.queue;
  assert.deepEqual(calls.at(-1), ["wheel", -600]);
  for (let index = 0; index < 10; index++) await reader.event(key("j"));
  assert.equal(reader.input.pendingWheelDelta, 600);
  await reader.input.flush();
  assert.deepEqual(calls.at(-1), ["wheel", 600]);
});

test("coordinate wheel changes focus before j is classified as text", async (t) => {
  const timerClock = clock(t);
  const { reader, calls, focus } = readerFixture(t, timerClock);
  await reader.event(mouse(65));
  await reader.event(mouse(65));
  focus.afterWheel = () => { focus.editable = true; };
  await reader.event(key("j"));
  assert.deepEqual(calls.slice(-4), [
    ["move", 5, 10], ["wheel", 100], ["editable", true], ["text", "j"],
  ]);
  assert.equal(reader.input.pendingWheelSteps, 0);
});

test("editable k flushes pending j scrolling after classification and before text", async (t) => {
  const timerClock = clock(t);
  const { reader, calls, focus } = readerFixture(t, timerClock);
  await reader.event(key("j"));
  await reader.event(key("j"));
  focus.editable = true;
  await reader.enqueue(() => reader.event(key("k")));
  assert.deepEqual(calls, [
    ["editable", false], ["wheel", 80], ["editable", false],
    ["editable", true], ["wheel", 80], ["text", "k"],
  ]);
  assert.equal(reader.input.directionReversals, 0);
  assert.equal(reader.input.cancelledScrolls, 0);
});

test("all shortcut and ordinary key barriers flush before checking editable", async (t) => {
  const timerClock = clock(t);
  const outcomes = new Map([
    ["h", ["action", "highlight"]], ["s", ["action", "strike"]],
    ["u", ["action", "undo"]], ["X", ["action", "clear"]],
    ["g", ["source"]], ["\r", ["key", "Enter"]], ["a", ["text", "a"]],
  ]);
  for (const value of [...outcomes.keys(), "?", "q"]) {
    const { reader, calls } = readerFixture(t, timerClock);
    await reader.event(key("j"));
    await reader.event(key("j"));
    calls.length = 0;
    await reader.enqueue(() => reader.event(key(value)));
    assert.deepEqual(calls.slice(0, 2), [["wheel", 80], ["editable", false]], value);
    if (outcomes.has(value)) assert.deepEqual(calls.at(-1), outcomes.get(value));
    else assert.equal(calls.length, 2);
    assert.equal(reader.input.pendingWheelSteps, 0);
    reader.stop();
  }
  const { reader, calls, focus } = readerFixture(t, timerClock);
  await reader.event(mouse(32));
  await reader.event(mouse(32, 2));
  focus.afterMove = () => { focus.editable = true; };
  await reader.event(key("h"));
  assert.deepEqual(calls.slice(-3), [["move", 15, 10], ["editable", true], ["text", "h"]]);
});

test("drag boundaries, paste and resize are direct FIFO barriers", async (t) => {
  const timerClock = clock(t);
  const { reader, calls } = readerFixture(t, timerClock);
  await reader.enqueue(() => reader.event(mouse(32)));
  await reader.enqueue(() => reader.event(mouse(32, 2)));
  await reader.enqueue(() => reader.event(mouse(0, 3)));
  assert.deepEqual(calls, [["move", 5, 10], ["move", 15, 10], ["move", 25, 10], ["down"]]);
  await reader.event(mouse(32, 4));
  await reader.event(mouse(32, 5));
  await reader.enqueue(() => reader.event(mouse(0, 6, 1, true)));
  assert.deepEqual(calls.slice(-3), [["move", 45, 10], ["move", 55, 10], ["up"]]);
  assert.equal(reader.mouseDown, false);

  for (const barrier of [
    () => reader.event({ type: "paste", value: "j h q" }),
    () => reader.event({ type: "geometry", kind: 6, width: 10, height: 20 }),
    () => reader.resize(),
  ]) {
    await reader.event(key("j"));
    await reader.event(key("j"));
    calls.length = 0;
    await reader.enqueue(barrier);
    assert.equal(calls[0][0], "wheel");
    assert.ok(["text", "resize"].includes(calls[1][0]));
    assert.equal(reader.input.pendingWheelSteps, 0);
  }
});

test("stop and immediate quit keys cancel queued input and all capture/settle timers", async (t) => {
  const timerClock = clock(t);
  for (const quit of [null, "\x03", "\x11"]) {
    for (const pointer of [false, true]) {
      const { reader, calls } = readerFixture(t, timerClock);
      if (pointer) {
        await reader.event(mouse(32));
        await reader.event(mouse(32, 2));
      } else {
        await reader.event(key("j"));
        await reader.event(key("j"));
      }
      reader.burstInput();
      reader.ready = true;
      reader.requestCapture();
      const count = calls.length;
      if (quit) await reader.event(key(quit));
      else reader.stop();
      assert.equal(calls.length, count, "immediate quit must not dispatch pending inputs");
      assert.equal(reader.input.pendingMove, null);
      assert.equal(reader.input.pendingWheelSteps, 0);
      assert.equal(reader.input.pendingWheelDelta, 0);
      assert.equal(reader.input.pendingWheelPoint, null);
      assert.equal(reader.input.timer, null);
      assert.equal(reader.captureTimer, null);
      assert.equal(reader.settleTimer, null);
      assert.equal(reader.capturePending, false);
      await timerClock.advance(1000);
      await reader.event(key("j"));
      assert.equal(calls.length, count);
    }
  }
  assert.equal(timerClock.timers.size, 0);
});

test("pending input changes focus before key classification", async (t) => {
  const timerClock = clock(t);
  const { reader, calls, focus } = readerFixture(t, timerClock);
  await reader.event(mouse(32));
  await reader.event(mouse(32, 2));
  focus.afterMove = () => { focus.editable = true; };
  await reader.event(key("j"));
  assert.deepEqual(calls, [
    ["move", 5, 10], ["move", 15, 10], ["editable", true], ["text", "j"],
  ]);
  assert.equal(reader.qualityController.burst, false);
});

test("stop during focus classification or a pointer flush cannot rearm input", async (t) => {
  const timerClock = clock(t);
  for (const duringMove of [false, true]) {
    const { reader, calls } = readerFixture(t, timerClock);
    let finish;
    if (duringMove) {
      await reader.event(mouse(32));
      await reader.event(mouse(32, 2));
      reader.page.mouse.move = () => new Promise((resolve) => { finish = resolve; });
    } else {
      reader.page.evaluate = () => new Promise((resolve) => { finish = resolve; });
    }
    const pending = reader.event(duringMove ? mouse(65) : key("j"));
    await new Promise(setImmediate);
    assert.equal(typeof finish, "function");
    reader.stop();
    finish(false);
    await pending;
    reader.burstInput();
    await timerClock.advance(1000);
    assert.equal(reader.input.pendingMove, null);
    assert.equal(reader.input.pendingWheelDelta, 0);
    assert.equal(reader.input.timer, null);
    assert.equal(reader.settleTimer, null);
    assert.equal(calls.filter(([kind]) => kind === "wheel" || kind === "text").length, 0);
  }
  assert.equal(timerClock.timers.size, 0);
});

test("interrupt during a click boundary move prevents the button operation", async (t) => {
  const timerClock = clock(t);
  for (const released of [false, true]) {
    const { reader, calls } = readerFixture(t, timerClock);
    reader.mouseDown = released;
    let finish;
    reader.page.mouse.move = () => new Promise((resolve) => { finish = resolve; });
    const boundary = reader.event(mouse(0, 1, 1, released));
    await new Promise(setImmediate);
    assert.equal(typeof finish, "function");
    await reader.event(key("\x03"));
    finish();
    await boundary;
    assert.equal(reader.stopped, true);
    assert.deepEqual(calls, []);
  }
});

test("adaptive mode tracks hold, EMA, and explicit quality options", () => {
  let time = 0;
  const controller = new AdaptiveQualityController({ now: () => time });
  assert.equal(controller.quality, "sharp");
  controller.activate();
  time = 249;
  assert.equal(controller.quality, "burst");
  controller.activate();
  time = 498;
  assert.equal(controller.burst, true);
  time++;
  assert.equal(controller.quality, "sharp");
  controller.present(10);
  controller.present(30);
  assert.equal(controller.presentEmaMs, 17);
  const transport = { dimensions: () => [80, 24] };
  assert.equal(new TerminalReader({}, {}, transport).qualityController.mode, "adaptive");
  for (const mode of ["adaptive", "sharp", "burst"])
    assert.equal(new TerminalReader({ quality: mode }, {}, transport).qualityController.mode, mode);
  assert.throws(() => new TerminalReader({ quality: "bad" }, {}, transport), /quality/i);
  for (const mode of ["sharp", "burst"]) {
    const fixed = new AdaptiveQualityController({ now: () => time, mode });
    assert.equal(fixed.quality, mode);
    fixed.activate();
    assert.equal(fixed.quality, mode);
    time += 250;
    assert.equal(fixed.quality, mode);
    assert.equal(fixed.burst, false);
  }
});

test("scroll and active drag extend burst by 250ms while hover and editable text stay sharp", async (t) => {
  const timerClock = clock(t);
  const { reader, focus } = readerFixture(t, timerClock);
  await reader.event(mouse(32));
  await reader.event(mouse(32, 2));
  await timerClock.advance(6);
  assert.equal(reader.qualityController.burst, false);
  focus.editable = true;
  await reader.event(key("j"));
  assert.equal(reader.qualityController.burst, false);
  focus.editable = false;
  await reader.event(key("j"));
  await timerClock.advance(249);
  assert.equal(reader.qualityController.quality, "burst");
  await reader.event(mouse(65));
  await timerClock.advance(1);
  assert.equal(reader.qualityController.quality, "burst");
  await timerClock.advance(249);
  assert.equal(reader.qualityController.quality, "sharp");
  await reader.event(mouse(0));
  assert.equal(reader.qualityController.burst, false);
  await reader.event(mouse(32, 4));
  assert.equal(reader.qualityController.burst, true);
  await timerClock.advance(249);
  await reader.event(mouse(32, 5));
  await timerClock.advance(249);
  assert.equal(reader.qualityController.burst, true);
  await reader.event(mouse(0, 5, 1, true));
  await timerClock.advance(250);
  assert.equal(reader.qualityController.burst, false);
  await reader.event(mouse(32, 6));
  assert.equal(reader.qualityController.burst, false);
});

test("capture spacing uses rounded capped EMA only during active burst", async (t) => {
  const timerClock = clock(t);
  const { reader } = readerFixture(t, timerClock, { fps: 20 });
  reader.ready = true;
  reader.lastCaptureAt = timerClock.now();
  const delay = () => timerClock.timers.get(reader.captureTimer).at - timerClock.now();
  const rearm = () => {
    clearTimeout(reader.captureTimer);
    reader.captureTimer = null;
    reader.requestCapture();
    return delay();
  };
  assert.equal(rearm(), 50);
  reader.qualityController.activate();
  assert.equal(rearm(), 50, "no EMA sample keeps the configured capture interval");
  reader.qualityController.present(10);
  reader.qualityController.present(30);
  assert.equal(reader.qualityController.presentEmaMs, 17);
  assert.equal(rearm(), 50);
  reader.qualityController.presentEmaMs = 180.6;
  assert.equal(rearm(), 181);
  reader.qualityController.presentEmaMs = 2000;
  assert.equal(rearm(), 1000);
  reader.qualityController.mode = "sharp";
  reader.lastPresentedDegraded = true;
  assert.equal(rearm(), 50, "sharp refresh uses the normal interval");
  reader.qualityController.mode = "adaptive";
  reader.qualityController.burstUntil = timerClock.now();
  assert.equal(rearm(), 50, "idle uses the normal interval");
});

test("scroll and drag rearm an already scheduled idle capture for burst latency", async (t) => {
  const timerClock = clock(t);
  for (const input of [mouse(65), mouse(32)]) {
    const { reader } = readerFixture(t, timerClock, { fps: 20 });
    reader.ready = true;
    reader.lastCaptureAt = timerClock.now();
    reader.qualityController.presentEmaMs = 900;
    if (input.button === 32) reader.mouseDown = true;
    reader.requestCapture();
    const idleTimer = reader.captureTimer;
    assert.equal(timerClock.timers.get(idleTimer).at, timerClock.now() + 50);
    await reader.event(input);
    assert.equal(timerClock.timers.has(idleTimer), false);
    assert.equal(timerClock.timers.get(reader.captureTimer).at, timerClock.now() + 900);
    reader.stop();
  }
});

function image(width = 64, height = 13, solid = null) {
  const chunk = (type, data) => {
    const out = Buffer.alloc(data.length + 12);
    out.writeUInt32BE(data.length);
    out.write(type, 4);
    data.copy(out, 8);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  const stride = width * 3 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const i = y * stride + 1 + x * 3;
    const gray = Math.round(x * 255 / (width - 1));
    raw[i] = y === 0 ? gray : (x * 31 + y * 7) % 256;
    raw[i + 1] = y === 0 ? gray : (x * 7 + y * 37) % 256;
    raw[i + 2] = y === 0 ? gray : (x * 19 + y * 13) % 256;
    if (solid) [raw[i], raw[i + 1], raw[i + 2]] = solid;
  }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

function validateSixel(frame, width, height) {
  const prefix = `\x1b[H\x1bP0;1;0q"1;1;${width};${height}`;
  assert.ok(frame.startsWith(prefix));
  assert.ok(frame.endsWith("\x1b\\"));
  const body = frame.slice(prefix.length, -2);
  const palette = new Set();
  const painted = new Uint8Array(width * height);
  let x = 0;
  let y = 0;
  let color;
  const paint = (character, count) => {
    assert.ok(palette.has(color), "all selected palette entries must be defined");
    const bits = character.charCodeAt(0) - 63;
    assert.ok(bits >= 0 && bits <= 63);
    assert.ok(x + count <= width);
    for (let column = 0; column < count; column++, x++)
      for (let bit = 0; bit < 6; bit++)
        if (bits & (1 << bit)) {
          assert.ok(y + bit < height, "partial bands must not paint the status row");
          painted[(y + bit) * width + x] = 1;
        }
  };
  for (let index = 0; index < body.length;) {
    const character = body[index++];
    if (character === "#") {
      const match = body.slice(index).match(/^(\d+)(?:;2;(\d+);(\d+);(\d+))?/);
      assert.ok(match);
      color = Number(match[1]);
      assert.ok(color < 24);
      if (match[2] !== undefined) {
        assert.ok(match.slice(2).every((value) => Number(value) <= 100));
        palette.add(color);
      }
      index += match[0].length;
    } else if (character === "!") {
      const match = body.slice(index).match(/^(\d+)([?-~])/);
      assert.ok(match && Number(match[1]) > 0);
      paint(match[2], Number(match[1]));
      index += match[0].length;
    } else if (character === "$") x = 0;
    else if (character === "-") { x = 0; y += 6; }
    else paint(character, 1);
  }
  assert.ok(painted.every((value) => value === 1), "every pixel must be painted");
  assert.ok(palette.size <= 24);
}

test("burst SIXEL uses a deterministic bounded palette and smaller output", () => {
  const png = image();
  const sharp = sixelSequence(png);
  const burst = sixelSequence(png, { quality: "burst" });
  // Captured from the pre-optimization encoder, including its palette order.
  assert.equal(createHash("sha256").update(sharp).digest("hex"),
    "ba8d3ae2ba9302168ae3c83062820038c3b6989df85183aca351d91ec08a1bb7");
  assert.equal(sharp, sixelSequence(png, { quality: "sharp" }));
  assert.equal(burst, sixelSequence(png, { quality: "burst" }));
  assert.ok((burst.match(/#\d+;2;/g) || []).length <= 24);
  assert.ok(burst.length < sharp.length);
  assert.ok(burst.startsWith("\x1b[H\x1bP") && burst.endsWith("\x1b\\"));
  validateSixel(burst, 64, 13);
  validateSixel(sixelSequence(image(80, 7), { quality: "burst" }), 80, 7);
  assert.throws(() => sixelSequence(png, { quality: "bad" }), /quality/);
});

test("burst SIXEL saves bytes for single-color images", () => {
  for (const color of [[255, 0, 0], [0, 0, 0], [255, 255, 255], [128, 128, 128]]) {
    for (const [width, height] of [[1, 1], [8, 13]]) {
      const png = image(width, height, color);
      const burst = sixelSequence(png, { quality: "burst" });
      assert.ok(burst.length < sixelSequence(png).length, `${color} ${width}x${height}`);
      validateSixel(burst, width, height);
    }
  }
});

test("idle settle rearms a slow burst capture using the normal interval", async (t) => {
  const timerClock = clock(t);
  const frames = [];
  const reader = new TerminalReader({ protocol: "sixel", fps: 20 }, {
    screenshot: async () => image(),
  }, {
    dimensions: () => [80, 24],
    present: async (frame) => { frames.push(frame); return frame.image?.length || 0; },
  });
  t.after(() => reader.stop());
  reader.qualityController.now = timerClock.now;
  reader.ready = true;
  reader.burstInput();
  await reader.capture();
  reader.qualityController.presentEmaMs = 900;
  reader.requestCapture();
  assert.equal(timerClock.timers.get(reader.captureTimer).at, 900);
  await timerClock.advance(249);
  assert.equal(frames.length, 1);
  await timerClock.advance(1);
  assert.equal(frames.length, 2, "idle sharp refresh must not wait for the old burst timer");
  assert.equal(reader.lastPresentedDegraded, false);
  await timerClock.advance(1000);
  assert.equal(frames.length, 2);
});

test("a burst frame finishing presentation after settle still requests its sharp refresh", async (t) => {
  const timerClock = clock(t);
  const frames = [];
  let finish;
  const reader = new TerminalReader({ protocol: "sixel", fps: 20 }, {
    screenshot: async () => image(),
  }, {
    dimensions: () => [80, 24],
    present: async (frame) => {
      frames.push(frame);
      if (frames.length === 1) await new Promise((resolve) => { finish = resolve; });
      return frame.image?.length || 0;
    },
  });
  t.after(() => { finish?.(); reader.stop(); });
  reader.qualityController.now = timerClock.now;
  reader.ready = true;
  reader.burstInput();
  const capture = reader.capture();
  await reader.queue;
  await new Promise(setImmediate);
  await timerClock.advance(250);
  assert.equal(reader.lastPresentedDegraded, false, "presentation is still outstanding");
  finish();
  await capture;
  assert.equal(reader.capturePending, true);
  await timerClock.advance(0);
  assert.equal(frames.length, 2);
  assert.equal(reader.lastPresentedDegraded, false);
});

test("degraded frames settle at 250ms with unchanged pixels and one metrics record per capture", async (t) => {
  const timerClock = clock(t);
  for (const protocol of ["sixel", "iterm2", "kitty"]) {
    const frames = [];
    const screenshots = [];
    const lines = [];
    const png = image();
    const reader = new TerminalReader({ protocol, fps: 20 }, {
      mouse: { move: async () => {}, wheel: async () => {} },
      screenshot: async (options) => { screenshots.push(options); return png; },
    }, { dimensions: () => [80, 24], present: async (frame) => { frames.push(frame); return frame.image?.length || 0; } });
    t.after(() => reader.stop());
    reader.qualityController.now = timerClock.now;
    reader.input.now = timerClock.now;
    reader.metrics = new FrameMetrics(new Writable({
      write: (chunk, _, done) => { lines.push(chunk.toString()); done(); },
    }));
    await reader.input.move({ x: 1, y: 1 });
    await reader.input.move({ x: 2, y: 2 });
    await reader.input.flush();
    await reader.input.wheel(100);
    await reader.input.wheel(100);
    await reader.input.wheel(-100);
    await reader.input.flush();
    reader.ready = true;
    reader.burstInput();
    await reader.capture();
    assert.equal(screenshots[0].type, protocol === "iterm2" ? "jpeg" : "png");
    if (protocol === "iterm2") assert.equal(screenshots[0].quality, 60);
    await timerClock.advance(249);
    assert.equal(frames.length, 1, "no sharp refresh before idle settle");
    await timerClock.advance(1);
    await reader.metrics.close();
    const records = lines.join("").trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(records.length, frames.length, "metrics add fields, not extra records");
    if (protocol === "kitty") assert.equal(frames.length, 1);
    else {
      assert.equal(frames.length, 2);
      assert.ok(frames[1].image);
      assert.equal(records[1].sharpRefresh, true);
      assert.equal(records[1].unchanged, true);
      assert.equal(records[1].quality, "sharp");
      assert.equal(records[1].burst, false);
      assert.equal(screenshots[1].type, "png");
      assert.equal(reader.lastPresentedDegraded, false);
    }
    assert.equal(records[0].qualityMode, "adaptive");
    assert.equal(records[0].quality, "burst");
    assert.equal(records[0].burst, true);
    assert.equal(records[0].sharpRefresh, false);
    assert.equal(typeof records[0].presentEmaMs, "number");
    assert.equal(records[0].coalescedMoves, 1);
    assert.equal(records[0].coalescedScrolls, 2);
    assert.equal(records[0].cancelledScrolls, 1);
    assert.equal(records[0].directionReversals, 1);
    await timerClock.advance(1000);
    assert.equal(frames.length, protocol === "kitty" ? 1 : 2, "settle produces only one refresh");
    reader.stop();
  }
});
