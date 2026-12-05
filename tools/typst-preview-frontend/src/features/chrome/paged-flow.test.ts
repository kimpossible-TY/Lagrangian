import { afterEach, expect, it, vi } from "vitest";
import { PagedFlow } from "./paged-flow";

const drawer = vi.hoisted(() => ({
  present: vi.fn(),
  clear: vi.fn(),
  suspend: vi.fn(),
  navigateAnchor: vi.fn<(key: string) => Promise<boolean>>(),
}));

vi.mock("../../../../reader-common/flow/drawer.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../../../reader-common/flow/drawer.js")>(),
  FlowDrawer: class {
    constructor(options: { navigateAnchor(key: string): Promise<boolean> }) {
      drawer.navigateAnchor.mockImplementation(options.navigateAnchor);
      return drawer;
    }
  },
}));
vi.mock("../../../../reader-common/flow/view.js", () => ({ mountFlowView: vi.fn() }));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it.each([
  ["replaced", "bbbbbbbbbbbbbbbb", false],
  ["deleted", null, false],
  ["unchanged", "aaaaaaaaaaaaaaaa", false],
  ["unchanged after newer scroll", "aaaaaaaaaaaaaaaa", true],
] as const)("validates %s Flow after receiving a same-frame target reply", async (_, nextToken, scrolled) => {
  vi.useFakeTimers();
  vi.stubGlobal("document", {});
  const identity = { proof: "v1:" + "0".repeat(32), frame: "1" };
  const position = { page_no: 2, x: 48, y: 100 };
  const query = { file: "main.typ", lines: [1, 1], label: "target" };
  let flowToken: string | null = "aaaaaaaaaaaaaaaa";
  const fetchFlow = vi.fn(async () =>
    flowToken === null
      ? new Response(null, { status: 404 })
      : Response.json({
          ...identity,
          flowToken,
          available: true,
          files: [{ sections: [{ target: query, nodes: [] }] }],
        }),
  );
  vi.stubGlobal("fetch", fetchFlow);
  const navigate = vi.fn(() => true);
  const element = { scrollTop: 0, scrollLeft: 0 } as HTMLElement;
  const reader = new PagedFlow(
    new URL("http://preview.test/__reader_paged_flow__"),
    element,
    element,
    element,
    vi.fn(),
    () => false,
    { capture: () => undefined, restore: vi.fn() },
    () => undefined,
    () => true,
    navigate,
  );
  const send = vi.fn((_message: string) => {});
  const receive = (index: number) =>
    reader.receive(
      JSON.stringify({
        ...identity,
        request: JSON.parse(send.mock.calls[index][0].slice("paged-flow ".length)).request,
        results: [{ status: "mapped", position }],
      }),
    );
  reader.accept(identity, send);
  await vi.advanceTimersByTimeAsync(0);
  expect(send).toHaveBeenCalledTimes(1);
  receive(0);
  await vi.advanceTimersByTimeAsync(0);
  expect(drawer.present).toHaveBeenCalledTimes(1);
  expect(fetchFlow).toHaveBeenCalledTimes(2);

  const activation = drawer.navigateAnchor("0");
  await vi.advanceTimersByTimeAsync(0);
  expect(send).toHaveBeenCalledTimes(2);
  expect(fetchFlow).toHaveBeenCalledTimes(3);
  flowToken = nextToken;
  if (scrolled) element.scrollTop = 500;
  receive(1);
  const current = nextToken === "aaaaaaaaaaaaaaaa" && !scrolled;
  await expect(activation).resolves.toBe(current);
  expect(fetchFlow).toHaveBeenCalledTimes(scrolled ? 3 : 4);
  expect(navigate).toHaveBeenCalledTimes(current ? 1 : 0);
  expect(drawer.clear).toHaveBeenCalledTimes(current || scrolled ? 0 : 1);
  reader.suspend();
});

it("batches valid target JSON at the UTF-8 envelope cap and preserves result order", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("document", {});
  const identity = { proof: "v1:" + "0".repeat(32), frame: "12345678901234567890" };
  const utf8 = new TextEncoder();
  const limit = 256 * 1024;
  const targets = Array.from({ length: 255 }, (_, i) => ({
    file: "\u0001".repeat(123) + "가".repeat(126) + ".typ",
    lines: [i + 1, i + 1],
    label: '"'.repeat(120) + "한".repeat(45),
  }));
  const whole = JSON.stringify({ ...identity, request: 1, targets });
  expect(whole.length).toBeLessThan(limit);
  expect(utf8.encode(whole).length).toBeGreaterThan(limit);
  for (const { file, label } of targets) {
    expect(utf8.encode(file).length).toBeLessThanOrEqual(512);
    expect(utf8.encode(label).length).toBeLessThanOrEqual(256);
  }
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({
    ...identity,
    available: true,
    flowToken: "aaaaaaaaaaaaaaaa",
    files: [{ sections: [{ target: null, nodes: targets.map((target) => ({ target, children: [] })) }] }],
  })));
  const element = {} as HTMLElement;
  const reader = new PagedFlow(
    new URL("http://preview.test/__reader_paged_flow__"), element, element, element,
    vi.fn(), () => false, { capture: () => undefined, restore: vi.fn() },
    () => undefined, () => true, vi.fn(),
  );
  const received: typeof targets = [];
  const send = vi.fn((message: string) => {
    expect(message.startsWith("paged-flow ")).toBe(true);
    const raw = message.slice("paged-flow ".length);
    expect(utf8.encode(raw).length).toBeLessThanOrEqual(limit);
    const { targets, ...reply } = JSON.parse(raw);
    expect(reply).toEqual({ ...identity, request: received.length ? 2 : 1 });
    received.push(...targets);
    const results = targets.map(({ lines: [line] }: { lines: number[] }) =>
      line % 2 === 0 ? { status: "unmapped" } : {
        status: "mapped", position: { page_no: 1, x: 0, y: line },
      },
    );
    reader.receive(JSON.stringify({ ...reply, frame: "2", results: [] }));
    reader.receive(JSON.stringify({ ...reply, results }));
  });
  reader.accept(identity, send);
  await vi.advanceTimersByTimeAsync(0);
  expect(send).toHaveBeenCalledTimes(2);
  expect(received).toEqual(targets);
  expect(drawer.present).toHaveBeenCalledTimes(1);
  const nodes = drawer.present.mock.calls[0][0].files[0].sections[0].nodes;
  expect(nodes.map(({ target }: { target: string | null }) => target))
    .toEqual(targets.map((_, i) => i % 2 === 0 ? String(i) : null));
  reader.suspend();
});
