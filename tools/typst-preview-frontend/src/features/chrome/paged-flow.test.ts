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
  ["replaced", "bbbbbbbbbbbbbbbb"],
  ["deleted", null],
  ["unchanged", "aaaaaaaaaaaaaaaa"],
])("validates %s Flow after receiving a same-frame target reply", async (_, nextToken) => {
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
  const element = {} as HTMLElement;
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
  receive(1);
  const current = nextToken === "aaaaaaaaaaaaaaaa";
  await expect(activation).resolves.toBe(current);
  expect(fetchFlow).toHaveBeenCalledTimes(4);
  expect(navigate).toHaveBeenCalledTimes(current ? 1 : 0);
  expect(drawer.clear).toHaveBeenCalledTimes(current ? 0 : 1);
  reader.suspend();
});
