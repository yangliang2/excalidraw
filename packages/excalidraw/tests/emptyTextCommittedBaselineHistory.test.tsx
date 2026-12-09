import { expect as matrixExpect } from "vitest";

import { MIME_TYPES } from "@excalidraw/common";
import {
  CaptureUpdateAction,
  StoreDelta,
  StoreIncrement,
  newElementWith,
  orderByFractionalIndex as matrixOrderByFractionalIndex,
  syncMovedIndices as matrixSyncMovedIndices,
  type CaptureUpdateActionType,
} from "@excalidraw/element";

import type { ExcalidrawElement } from "@excalidraw/element/types";

import { actionChangeViewBackgroundColor } from "../actions/actionCanvas";
import { actionLoadScene } from "../actions/actionExport";
import { createPasteEvent, serializeAsClipboardJSON } from "../clipboard";
import * as filesystem from "../data/filesystem";
import { serializeAsJSON, serializeLibraryAsJSON } from "../data/json";
import { Excalidraw } from "../index";

import { API } from "./helpers/api";
import { Keyboard, Pointer, UI } from "./helpers/ui";
import { getTextEditor, updateTextEditor } from "./queries/dom";
import { act, fireEvent, GlobalTestState, render, waitFor } from "./test-utils";

const { h } = window;
const red = "#ff0000";
const blue = "#0000ff";

const dropScene = (file: File, shiftKey = false) => {
  const canvas = GlobalTestState.interactiveCanvas;
  const event = new h.app.ownerWindow.MouseEvent("drop", {
    bubbles: true,
    clientX: 350,
    clientY: 350,
    shiftKey,
  });
  Object.defineProperty(event, "dataTransfer", {
    value: {
      types: ["Files"],
      files: [file],
      items: [{ kind: "file", type: file.type, getAsFile: () => file }],
    },
  });
  fireEvent(canvas, event);
};

const dropSceneAndUndoAtFirstUpdate = async <T,>(
  file: File,
  type: ExcalidrawElement["type"],
  observe: (element: ExcalidrawElement) => T,
  shiftKey = false,
) => {
  // The first element notification precedes any later task that could hide
  // a gap between the scene update and its React/Store commit.
  const firstUpdate = new Promise<T>((resolve) => {
    const unsubscribe = h.app.scene.onUpdate(() => {
      const element = h.app.scene
        .getNonDeletedElements()
        .find((element) => element.type === type);
      if (!element) {
        return;
      }
      unsubscribe();
      h.app.ownerWindow.queueMicrotask(() => {
        const observation = observe(element);
        Keyboard.undo();
        resolve(observation);
      });
    });
  });
  await act(async () => {
    dropScene(file, shiftKey);
    await firstUpdate;
  });
  return firstUpdate;
};

const ellipseSceneFile = () =>
  new h.app.ownerWindow.File(
    [
      serializeAsJSON(
        [API.createElement({ type: "ellipse", id: "loaded" })],
        { ...h.state, viewBackgroundColor: red },
        {},
        "local",
      ),
    ],
    "scene.excalidraw",
    { type: MIME_TYPES.json },
  );

it.each(["excalidraw", "png", "svg"])(
  "commits the dropped %s replacement with its Undo toast",
  async (extension) => {
    await render(<Excalidraw handleKeyboardGlobally />);
    const originalColor = h.state.viewBackgroundColor;
    const original = UI.createElement("rectangle", {
      x: 200,
      y: 200,
      width: 30,
      height: 30,
    });
    const depth = h.history.undoStack.length;
    const isSceneFile = extension === "excalidraw";
    const file = isSceneFile
      ? ellipseSceneFile()
      : await API.loadFile(`./fixtures/smiley_embedded_v2.${extension}`);
    const observation = await dropSceneAndUndoAtFirstUpdate(
      file,
      isSceneFile ? "ellipse" : "text",
      (element) => ({
        id: element.id,
        toast: h.state.toast?.message,
        color: h.state.viewBackgroundColor,
        committedColor: h.store.snapshot.appState.viewBackgroundColor,
        committed: h.store.snapshot.elements.get(element.id)?.isDeleted,
        depth: h.history.undoStack.length,
      }),
    );
    expect(observation).toMatchObject({
      toast: expect.stringMatching(/^Content replaced\. .+Z to undo$/),
      committed: false,
      committedColor: isSceneFile ? red : observation.color,
      depth: depth + 1,
    });
    if (isSceneFile) {
      expect(observation.color).toBe(red);
    }
    expect(h.app.scene.getNonDeletedElements().map(({ id }) => id)).toEqual([
      original.id,
    ]);
    expect(h.state.viewBackgroundColor).toBe(originalColor);
    Keyboard.redo();
    expect(h.app.scene.getNonDeletedElements().map(({ id }) => id)).toEqual([
      observation.id,
    ]);
    expect(h.state.viewBackgroundColor).toBe(observation.color);
  },
);

it.each([
  { input: "", size: 10, labelEntries: 1 },
  { input: "Draft label", size: 10, labelEntries: 1 },
  { input: "", size: 200, labelEntries: 0 },
])(
  "commits Shift-drop before Undo with label $input on a $size px shape",
  async ({ input, size, labelEntries }) => {
    const onIncrement = vi.fn<(increment: StoreIncrement) => void>();
    await render(
      <Excalidraw
        handleKeyboardGlobally
        onIncrement={input ? onIncrement : undefined}
      />,
    );
    const { container, editor, expectScene, originalColor } =
      await openEmptyLabel(size);
    if (input) {
      updateTextEditor(editor, input);
    }
    const labelId = h.state.editingTextElement!.id;
    const before = h.store.snapshot;
    const depth = h.history.undoStack.length;
    onIncrement.mockClear();
    const observation = await dropSceneAndUndoAtFirstUpdate(
      ellipseSceneFile(),
      "ellipse",
      (element) => ({
        id: element.id,
        editorConnected: editor.isConnected,
        editing: h.state.editingTextElement,
        selected: h.state.selectedElementIds,
        color: h.state.viewBackgroundColor,
        snapshot: h.store.snapshot,
        depth: h.history.undoStack.length,
        durable: onIncrement.mock.calls
          .map(([increment]) => increment)
          .filter(StoreIncrement.isDurable),
      }),
      true,
    );
    const live = (id: string) => h.app.scene.getNonDeletedElement(id);
    const expectSubmittedLabel = () => {
      if (input) {
        expect(live(labelId)).toMatchObject({
          originalText: input,
          containerId: container.id,
        });
      } else {
        expect(live(labelId)).toBeNull();
      }
      expect(live(container.id)?.boundElements ?? []).toEqual(
        input ? [{ id: labelId, type: "text" }] : [],
      );
    };

    expect(observation).toMatchObject({
      editorConnected: false,
      editing: null,
      selected: { [observation.id]: true },
      color: originalColor,
      depth: depth + labelEntries + 1,
    });
    expect(observation.snapshot.elements.get(observation.id)?.isDeleted).toBe(
      false,
    );
    expect(live(observation.id)).toBeNull();
    expectSubmittedLabel();
    expect(h.state.viewBackgroundColor).toBe(originalColor);
    if (input) {
      expect(observation.durable).toHaveLength(2);
      const [label, insertion] = observation.durable;
      const submitted = before.applyChange(label.change);
      expect(submitted.elements.get(observation.id)).toBeUndefined();
      const inserted = submitted.applyChange(insertion.change);
      expect(inserted.elements.get(observation.id)?.isDeleted).toBe(false);
      expect(inserted.elements.get(labelId)).toMatchObject({
        isDeleted: false,
        originalText: input,
        containerId: container.id,
      });
      expect(inserted.elements.get(container.id)?.boundElements).toEqual([
        { id: labelId, type: "text" },
      ]);
    }

    Keyboard.redo();
    expect(live(observation.id)?.type).toBe("ellipse");
    expect(h.state.selectedElementIds).toEqual({ [observation.id]: true });
    expectSubmittedLabel();
    Keyboard.undo();
    if (labelEntries) {
      Keyboard.undo();
      expectScene(originalColor);
    }
  },
);

describe.each(["drop", "Open File"] as const)(
  "scene replacement via %s",
  (entry) => {
    it.each([false, true])(
      "commits before the first Undo after a scene update (nonempty=%s)",
      async (nonempty) => {
        const onIncrement = vi.fn<(increment: StoreIncrement) => void>();
        await render(
          <Excalidraw
            handleKeyboardGlobally
            onIncrement={nonempty ? onIncrement : undefined}
          />,
        );
        const { editor, expectScene, originalColor } = await openEmptyLabel(10);
        if (nonempty) {
          updateTextEditor(editor, "Uncommitted label");
        }
        const labelId = h.state.editingTextElement!.id;
        const before = h.store.snapshot;
        const beforeAppState = h.state;
        const undoDepth = h.history.undoStack.length;
        onIncrement.mockClear();
        const ellipse = API.createElement({ type: "ellipse", id: "loaded" });
        const file = new h.app.ownerWindow.File(
          [
            serializeAsJSON(
              [ellipse],
              { ...h.state, viewBackgroundColor: red },
              {},
              "local",
            ),
          ],
          "scene.excalidraw",
          { type: MIME_TYPES.json },
        );

        const firstUpdate = new Promise<{
          editing: string | null;
          connected: boolean;
          committed: string[];
          depth: number;
          increments: StoreIncrement[];
        }>((resolve) => {
          const unsubscribe = h.app.scene.onUpdate(() => {
            if (!h.app.scene.getNonDeletedElement(ellipse.id)) {
              return;
            }
            unsubscribe();
            h.app.ownerWindow.queueMicrotask(() => {
              const observation = {
                editing: h.state.editingTextElement?.id ?? null,
                connected: editor.isConnected,
                committed: [...h.store.snapshot.elements.values()]
                  .filter((el) => !el.isDeleted)
                  .map((el) => el.id),
                depth: h.history.undoStack.length,
                increments: onIncrement.mock.calls.map(
                  ([increment]) => increment,
                ),
              };
              Keyboard.undo();
              resolve(observation);
            });
          });
        });

        await act(async () => {
          if (entry === "drop") {
            dropScene(file);
          } else {
            vi.spyOn(filesystem, "fileOpen").mockResolvedValueOnce(file);
            h.app.actionManager.executeAction(actionLoadScene, "api");
          }
          await firstUpdate;
        });
        const observation = await firstUpdate;
        expect(observation).toMatchObject({
          editing: null,
          connected: false,
          committed: [ellipse.id],
          depth: undoDepth + 1,
        });
        if (nonempty) {
          const durable = observation.increments.filter(
            StoreIncrement.isDurable,
          );
          expect(durable).toHaveLength(1);
          expect(durable[0].change.elements[labelId]).toBeUndefined();
          const [elements, state] = StoreDelta.applyTo(
            durable[0].delta,
            before.elements,
            beforeAppState,
          );
          const live = [...elements.values()].filter((el) => !el.isDeleted);
          expect(live.map((el) => el.id)).toEqual([ellipse.id]);
          expect(live[0].boundElements ?? []).toEqual([]);
          expect(state.viewBackgroundColor).toBe(red);
        }
        expect(before.elements.get(labelId)).toBeUndefined();
        expectScene(originalColor);
        Keyboard.redo();
        expect(h.app.scene.getNonDeletedElements().map((el) => el.id)).toEqual([
          ellipse.id,
        ]);
        expect(h.state.viewBackgroundColor).toBe(red);
      },
    );
  },
);

it.each(["invalid drop", "cancelled Open File"] as const)(
  "preserves the draft and history after %s",
  async (entry) => {
    await render(<Excalidraw handleKeyboardGlobally />);
    const { editor } = await openEmptyLabel(10);
    updateTextEditor(editor, "Draft label");
    const labelId = h.state.editingTextElement!.id;
    const previous = h.store.snapshot;
    const undoDepth = h.history.undoStack.length;
    if (entry === "invalid drop") {
      dropScene(
        new h.app.ownerWindow.File(
          ["invalid scene data"],
          "invalid.excalidraw",
          {
            type: MIME_TYPES.json,
          },
        ),
      );
      await waitFor(() => expect(h.state.errorMessage).toBeTruthy());
    } else {
      const abort = new h.app.ownerWindow.DOMException(
        "Cancelled",
        "AbortError",
      );
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        vi.spyOn(filesystem, "fileOpen").mockRejectedValueOnce(abort);
        h.app.actionManager.executeAction(actionLoadScene, "api");
        await waitFor(() => expect(warn).toHaveBeenCalledWith(abort));
      } finally {
        warn.mockRestore();
      }
    }
    expect(editor.isConnected).toBe(true);
    expect(editor.value).toBe("Draft label");
    expect(h.state.editingTextElement?.id).toBe(labelId);
    expect(h.store.snapshot.elements).toBe(previous.elements);
    expect(h.history.undoStack).toHaveLength(undoDepth);
  },
);

const setBackground = (
  viewBackgroundColor: string,
  captureUpdate: CaptureUpdateActionType,
) => h.app.updateScene({ appState: { viewBackgroundColor }, captureUpdate });

const reviseElement = (
  id: string,
  captureUpdate: CaptureUpdateActionType,
  fields: {
    x?: number;
    opacity?: number;
    customData?: Record<string, unknown>;
  },
) =>
  act(() => {
    h.app.updateScene({
      elements: h.app.scene
        .getElementsIncludingDeleted()
        .map((el) => (el.id === id ? newElementWith(el, fields, true) : el)),
      captureUpdate,
    });
  });

const openEmptyLabel = async (size = 200) => {
  const originalColor = h.state.viewBackgroundColor;
  const container = UI.createElement("rectangle", {
    x: 200,
    y: 200,
    width: size,
    height: size,
  });
  new Pointer("mouse").doubleClickAt(200 + size / 2, 200 + size / 2);
  const editor = await getTextEditor();
  const expectScene = (
    color: string,
    geometry = { width: size, height: size },
  ) => {
    expect(h.state.viewBackgroundColor).toBe(color);
    const live = h.app.scene.getNonDeletedElement(container.id);
    expect(live).toMatchObject(geometry);
    expect(live?.boundElements ?? []).toEqual([]);
    expect(h.app.scene.getNonDeletedElements().map((el) => el.id)).toEqual([
      container.id,
    ]);
  };
  return { container, editor, expectScene, originalColor };
};

describe("label draft transaction boundaries", () => {
  const drawLargeRectangle = () =>
    UI.createElement("rectangle", {
      x: 200,
      y: 200,
      width: 200,
      height: 200,
    });

  const startLabel = () => new Pointer("mouse").doubleClickAt(300, 300);

  it.each([false, true])(
    "reverses a background change queued before draft start (subscriber: %s)",
    async (subscribe) => {
      await render(
        <Excalidraw
          handleKeyboardGlobally
          onIncrement={subscribe ? vi.fn() : undefined}
        />,
      );
      const container = drawLargeRectangle();
      const original = h.state.viewBackgroundColor;
      const depth = h.history.undoStack.length;

      act(() => {
        setBackground(red, CaptureUpdateAction.NEVER);
        startLabel();
        h.app.actionManager.executeAction(
          actionChangeViewBackgroundColor,
          "api",
          { viewBackgroundColor: original },
        );
      });
      expect(h.state.viewBackgroundColor).toBe(original);
      expect(h.store.snapshot.appState.viewBackgroundColor).toBe(original);
      Keyboard.exitTextEditor(await getTextEditor());
      expect(h.history.undoStack).toHaveLength(depth + 1);
      Keyboard.undo();
      expect(h.state.viewBackgroundColor).toBe(red);
      expect(h.app.scene.getNonDeletedElement(container.id)).not.toBeNull();
      Keyboard.redo();
      expect(h.state.viewBackgroundColor).toBe(original);
    },
  );

  it.each([
    { captureUpdate: CaptureUpdateAction.NEVER, sequence: "separate" },
    { captureUpdate: CaptureUpdateAction.IMMEDIATELY, sequence: "separate" },
    { captureUpdate: CaptureUpdateAction.NEVER, sequence: "confirm" },
    { captureUpdate: CaptureUpdateAction.IMMEDIATELY, sequence: "confirm" },
    { captureUpdate: CaptureUpdateAction.NEVER, sequence: "batched" },
    { captureUpdate: CaptureUpdateAction.IMMEDIATELY, sequence: "batched" },
  ])(
    "undoes local input to an explicitly cleared label ($captureUpdate, $sequence)",
    async ({ captureUpdate, sequence }) => {
      const onIncrement = vi.fn<(increment: StoreIncrement) => void>();
      await render(
        <Excalidraw
          handleKeyboardGlobally
          onIncrement={sequence === "separate" ? undefined : onIncrement}
        />,
      );
      const { container, editor } = await openEmptyLabel();
      const labelId = h.state.editingTextElement!.id;
      const reference = { type: "text", id: labelId };
      const originalText = "Published host label";
      const localText = "Local input after the host cleared the label";
      const undoDepth = h.history.undoStack.length;
      const immediately = captureUpdate === CaptureUpdateAction.IMMEDIATELY;
      onIncrement.mockClear();
      const revise = (
        value: string,
        capture: CaptureUpdateActionType,
        bind = false,
      ) =>
        h.app.updateScene({
          elements: h.app.scene.getElementsIncludingDeleted().map((el) => {
            if (el.id === labelId && el.type === "text") {
              return newElementWith(
                el,
                { originalText: value, text: value },
                true,
              );
            }
            return bind && el.id === container.id
              ? newElementWith(el, {
                  boundElements: [{ id: labelId, type: "text" }],
                })
              : el;
          }),
          captureUpdate: capture,
        });
      const expectLabel = (
        getElement: (id: string) => unknown,
        originalText: string,
      ) => {
        expect(getElement(labelId)).toMatchObject({
          originalText,
          containerId: container.id,
          isDeleted: false,
        });
        expect(getElement(container.id)).toMatchObject({
          boundElements: [reference],
        });
      };
      const publish = () =>
        revise(originalText, CaptureUpdateAction.NEVER, true);
      const expectCommittedLabel = (text: string) =>
        expectLabel((id) => h.store.snapshot.elements.get(id), text);
      const expectVisibleLabel = (text: string) =>
        expectLabel((id) => h.app.scene.getNonDeletedElement(id), text);

      if (sequence === "batched") {
        act(() => {
          publish();
          revise("", captureUpdate);
        });
      } else {
        act(publish);
        expectCommittedLabel(originalText);
        if (sequence === "confirm") {
          act(() => revise("", CaptureUpdateAction.EVENTUALLY));
          expectVisibleLabel("");
          expectCommittedLabel(originalText);
        }
        act(() => revise("", captureUpdate));
      }
      expect(editor.isConnected).toBe(true);
      expectVisibleLabel("");
      expectCommittedLabel("");
      expect(h.history.undoStack).toHaveLength(undoDepth + Number(immediately));
      if (sequence !== "separate") {
        const durable = onIncrement.mock.calls
          .map(([increment]) => increment)
          .filter(StoreIncrement.isDurable);
        expect(durable).toHaveLength(Number(immediately));
        if (immediately) {
          expect(durable[0].change.elements[labelId]).toMatchObject({
            originalText: "",
            containerId: container.id,
          });
        }
      }

      updateTextEditor(editor, localText);
      Keyboard.exitTextEditor(editor);
      expectVisibleLabel(localText);
      expect(h.history.undoStack).toHaveLength(
        undoDepth + Number(immediately) + 1,
      );
      Keyboard.undo();
      expectVisibleLabel("");
      expectCommittedLabel("");
      if (immediately) {
        Keyboard.undo();
        expectVisibleLabel(originalText);
        Keyboard.redo();
        expectVisibleLabel("");
      }
      Keyboard.redo();
      expectVisibleLabel(localText);
      expectCommittedLabel(localText);
    },
  );

  it.each([CaptureUpdateAction.NEVER, CaptureUpdateAction.IMMEDIATELY])(
    "keeps a locally erased draft out of an echoed %s update",
    async (captureUpdate) => {
      await render(<Excalidraw handleKeyboardGlobally />);
      const { editor } = await openEmptyLabel();
      const labelId = h.state.editingTextElement!.id;
      updateTextEditor(editor, "Local draft");
      updateTextEditor(editor, "");
      const undoDepth = h.history.undoStack.length;
      act(() =>
        h.app.updateScene({
          elements: h.app.scene
            .getElementsIncludingDeleted()
            .map((el) =>
              el.id === labelId ? newElementWith(el, {}, true) : el,
            ),
          captureUpdate,
        }),
      );
      expect(h.app.scene.getNonDeletedElement(labelId)?.id).toBe(labelId);
      expect(h.store.snapshot.elements.get(labelId)).toBeUndefined();
      Keyboard.exitTextEditor(editor);
      expect(h.app.scene.getNonDeletedElement(labelId)).toBeNull();
      expect(h.history.undoStack).toHaveLength(undoDepth);
    },
  );

  it.each([200, 250])(
    "does not record a host-only resize to 250×%s when an empty label is submitted",
    async (height) => {
      await render(<Excalidraw handleKeyboardGlobally />);
      const { container, editor } = await openEmptyLabel();
      const undoDepth = h.history.undoStack.length;
      act(() =>
        h.app.updateScene({
          elements: h.app.scene
            .getElementsIncludingDeleted()
            .map((element) =>
              element.id === container.id
                ? newElementWith(element, { width: 250, height })
                : element,
            ),
          captureUpdate: CaptureUpdateAction.EVENTUALLY,
        }),
      );
      Keyboard.exitTextEditor(editor);
      expect(h.history.undoStack).toHaveLength(undoDepth);
      expect(h.app.scene.getNonDeletedElement(container.id)).toMatchObject({
        width: 250,
        height,
      });
      Keyboard.undo();
      expect(h.app.scene.getNonDeletedElement(container.id)).toBeNull();
      Keyboard.redo();
      expect(h.app.scene.getNonDeletedElement(container.id)).toMatchObject({
        width: 200,
        height: 200,
      });
    },
  );

  describe.each([CaptureUpdateAction.NEVER, CaptureUpdateAction.IMMEDIATELY])(
    "confirming a host label with %s",
    (captureUpdate) => {
      it.each(["body", "metadata"] as const)(
        "restores the host's %s revision when undoing subsequent local input",
        async (field) => {
          await render(<Excalidraw handleKeyboardGlobally />);
          const { container, editor } = await openEmptyLabel();
          const draftText = "Local draft";
          const hostText = field === "body" ? "Host revision" : draftText;
          const localText = "Local edit after host revision";
          const customData = { revision: 42 };
          updateTextEditor(editor, draftText);
          const labelId = h.state.editingTextElement!.id;
          const undoDepth = h.history.undoStack.length;
          const revise = (mode: CaptureUpdateActionType) =>
            act(() =>
              h.app.updateScene({
                elements: h.app.scene
                  .getElementsIncludingDeleted()
                  .map((el) =>
                    el.id === labelId && el.type === "text"
                      ? newElementWith(
                          el,
                          field === "body"
                            ? { originalText: hostText, text: hostText }
                            : { customData },
                          true,
                        )
                      : el,
                  ),
                captureUpdate: mode,
              }),
            );
          if (field === "body") {
            revise(CaptureUpdateAction.EVENTUALLY);
            expect(h.app.scene.getNonDeletedElement(labelId)).toMatchObject({
              originalText: hostText,
            });
          }
          revise(captureUpdate);
          const expectedRevision = {
            originalText: hostText,
            containerId: container.id,
            ...(field === "metadata" ? { customData } : {}),
          };
          expect(h.store.snapshot.elements.get(labelId)).toMatchObject(
            expectedRevision,
          );
          expect(
            h.store.snapshot.elements.get(container.id)?.boundElements,
          ).toContainEqual({ type: "text", id: labelId });
          const expectBinding = () =>
            expect(
              h.app.scene.getNonDeletedElement(container.id)?.boundElements,
            ).toContainEqual({ type: "text", id: labelId });
          updateTextEditor(editor, localText);
          Keyboard.exitTextEditor(editor);
          Keyboard.undo();
          expect(h.app.scene.getNonDeletedElement(labelId)).toMatchObject(
            expectedRevision,
          );
          expectBinding();
          Keyboard.redo();
          expect(h.app.scene.getNonDeletedElement(labelId)).toMatchObject({
            ...expectedRevision,
            originalText: localText,
          });
          expectBinding();

          expect(h.store.snapshot.elements.get(labelId)).toMatchObject({
            ...expectedRevision,
            originalText: localText,
          });
          expect(h.history.undoStack).toHaveLength(
            undoDepth +
              1 +
              Number(captureUpdate === CaptureUpdateAction.IMMEDIATELY),
          );
        },
      );

      it("keeps a version-only echo of an unsubmitted label out of history", async () => {
        await render(<Excalidraw handleKeyboardGlobally />);
        const independent = UI.createElement("rectangle", {
          x: 450,
          y: 200,
          width: 50,
          height: 50,
        });
        const { container, editor } = await openEmptyLabel();
        const labelId = h.state.editingTextElement!.id;
        updateTextEditor(editor, "Local draft");
        act(() =>
          h.app.updateScene({
            elements: h.app.scene.getElementsIncludingDeleted().map((el) => {
              if (el.id === independent.id) {
                return newElementWith(el, { x: 470 });
              }
              return el.id === labelId ? newElementWith(el, {}, true) : el;
            }),
            captureUpdate,
          }),
        );
        expect(h.store.snapshot.elements.get(independent.id)?.x).toBe(470);
        expect(h.store.snapshot.elements.get(labelId)).toBeUndefined();
        expect(
          h.store.snapshot.elements.get(container.id)?.boundElements ?? [],
        ).toEqual([]);
        Keyboard.exitTextEditor(editor);
        Keyboard.undo();
        expect(h.app.scene.getNonDeletedElement(labelId)).toBeNull();
        expect(h.app.scene.getNonDeletedElement(independent.id)?.x).toBe(470);
      });
    },
  );

  it("captures each explicit update across the start of a draft in one batch", async () => {
    const onIncrement = vi.fn<(increment: StoreIncrement) => void>();
    await render(
      <Excalidraw handleKeyboardGlobally onIncrement={onIncrement} />,
    );
    const container = drawLargeRectangle();
    const originalColor = h.state.viewBackgroundColor;
    const undoDepth = h.history.undoStack.length;
    onIncrement.mockClear();

    act(() => {
      setBackground(red, CaptureUpdateAction.IMMEDIATELY);
      startLabel();
      setBackground(blue, CaptureUpdateAction.IMMEDIATELY);
    });
    const colors = onIncrement.mock.calls
      .map(([increment]) => increment)
      .filter(StoreIncrement.isDurable)
      .map(({ change }) => change.appState.viewBackgroundColor);
    expect(colors).toEqual([red, blue]);
    expect(h.store.snapshot.appState.viewBackgroundColor).toBe(blue);
    Keyboard.exitTextEditor(await getTextEditor());
    expect(h.history.undoStack).toHaveLength(undoDepth + 2);

    const expectColor = (color: string) => {
      expect(h.state.viewBackgroundColor).toBe(color);
      expect(h.app.scene.getNonDeletedElement(container.id)).toMatchObject({
        width: 200,
        height: 200,
      });
    };
    Keyboard.undo();
    expectColor(red);
    Keyboard.undo();
    expectColor(originalColor);
    Keyboard.redo();
    expectColor(red);
    Keyboard.redo();
    expectColor(blue);
  });

  it("captures the final scene name with the batch-end canvas action", async () => {
    await render(<Excalidraw handleKeyboardGlobally />);
    const { editor, expectScene, originalColor } = await openEmptyLabel();
    const originalName = h.state.name;
    const undoDepth = h.history.undoStack.length;
    act(() => {
      h.app.actionManager.executeAction(
        actionChangeViewBackgroundColor,
        "api",
        {
          viewBackgroundColor: red,
        },
      );
      h.app.updateScene({
        appState: { name: "Renamed in the same batch" },
        captureUpdate: CaptureUpdateAction.EVENTUALLY,
      });
    });
    expect(h.store.snapshot.appState).toMatchObject({
      viewBackgroundColor: red,
      name: "Renamed in the same batch",
    });
    Keyboard.exitTextEditor(editor);
    expect(h.history.undoStack).toHaveLength(undoDepth + 1);

    Keyboard.undo();
    expectScene(originalColor);
    expect(h.state.name).toBe(originalName);
    Keyboard.redo();
    expectScene(red);
    expect(h.state.name).toBe("Renamed in the same batch");
  });

  it.each(["remove", "soft-delete", "reset"] as const)(
    "restores ordinary scene capture after the host invalidates a draft: %s",
    async (operation) => {
      await render(<Excalidraw handleKeyboardGlobally />);
      drawLargeRectangle();
      startLabel();
      const editor = await getTextEditor();
      const labelId = h.state.editingTextElement!.id;

      act(() => {
        if (operation === "reset") {
          h.app.api.resetScene();
        } else {
          const elements = h.app.scene.getElementsIncludingDeleted();
          h.app.updateScene({
            elements:
              operation === "remove"
                ? elements.filter(({ id }) => id !== labelId)
                : elements.map((element) =>
                    element.id === labelId
                      ? newElementWith(element, { isDeleted: true })
                      : element,
                  ),
            captureUpdate: CaptureUpdateAction.NEVER,
          });
        }
      });
      if (editor.isConnected) {
        Keyboard.exitTextEditor(editor);
      }
      expect(h.state.editingTextElement).toBeNull();
      expect(h.app.scene.getNonDeletedElement(labelId)).toBeNull();

      const committedColor = h.store.snapshot.appState.viewBackgroundColor;
      const undoDepth = h.history.undoStack.length;
      act(() => setBackground(red, CaptureUpdateAction.EVENTUALLY));
      expect(h.state.viewBackgroundColor).toBe(red);
      act(() => setBackground(red, CaptureUpdateAction.IMMEDIATELY));
      expect(h.store.snapshot.appState.viewBackgroundColor).toBe(
        committedColor,
      );
      expect(h.history.undoStack).toHaveLength(undoDepth);
    },
  );

  it("keeps an invalidated draft out of a pending canvas capture", async () => {
    const onIncrement = vi.fn<(increment: StoreIncrement) => void>();
    await render(
      <Excalidraw handleKeyboardGlobally onIncrement={onIncrement} />,
    );
    const { container, originalColor } = await openEmptyLabel(10);
    const labelId = h.state.editingTextElement!.id;
    onIncrement.mockClear();

    act(() => {
      h.app.actionManager.executeAction(
        actionChangeViewBackgroundColor,
        "api",
        {
          viewBackgroundColor: red,
        },
      );
      h.app.updateScene({
        elements: h.app.scene
          .getElementsIncludingDeleted()
          .filter(({ id }) => id !== labelId),
        captureUpdate: CaptureUpdateAction.NEVER,
      });
    });

    const durable = onIncrement.mock.calls
      .map(([increment]) => increment)
      .filter(StoreIncrement.isDurable);
    expect(durable).toHaveLength(1);
    expect(durable[0].change.elements).toEqual({});
    expect(durable[0].change.appState.viewBackgroundColor).toBe(red);
    expect(h.store.snapshot.elements.get(container.id)).toMatchObject({
      width: 10,
      height: 10,
    });
    expect(
      h.app.scene.getNonDeletedElement(container.id)?.boundElements ?? [],
    ).toEqual([]);
    Keyboard.undo();
    expect(h.state.viewBackgroundColor).toBe(originalColor);
    expect(h.app.scene.getNonDeletedElement(container.id)).toMatchObject({
      width: 10,
      height: 10,
    });
  });

  it("captures the label geometry after a background action commits transient opacity", async () => {
    await render(<Excalidraw handleKeyboardGlobally />);
    const { container, editor } = await openEmptyLabel(10);
    const { id } = container;
    const originalGeometry = { x: 200, y: 200, width: 10, height: 10 };
    updateTextEditor(editor, "Order approved");
    const labelId = h.state.editingTextElement!.id;
    const labelBinding = { id: labelId, type: "text" };
    const live = () => h.app.scene.getNonDeletedElement(id);
    reviseElement(id, CaptureUpdateAction.EVENTUALLY, { opacity: 50 });
    act(() =>
      h.app.actionManager.executeAction(
        actionChangeViewBackgroundColor,
        "api",
        { viewBackgroundColor: red },
      ),
    );
    expect(h.store.snapshot.elements.get(id)).toMatchObject({
      ...originalGeometry,
      opacity: 50,
    });
    expect(h.store.snapshot.elements.has(labelId)).toBe(false);
    Keyboard.exitTextEditor(editor);

    const submitted = live()!;
    expect(submitted.height).toBeGreaterThan(originalGeometry.height);
    expect(submitted.boundElements).toContainEqual(labelBinding);
    Keyboard.undo();
    expect(live()).toMatchObject({ ...originalGeometry, opacity: 50 });
    expect(live()?.boundElements ?? []).toEqual([]);
    expect(h.app.scene.getNonDeletedElement(labelId)).toBeNull();
    expect(h.state.viewBackgroundColor).toBe(red);

    Keyboard.redo();
    expect(live()).toMatchObject({
      x: submitted.x,
      y: submitted.y,
      width: submitted.width,
      height: submitted.height,
      opacity: 50,
    });
    expect(live()?.boundElements).toContainEqual(labelBinding);
    expect(h.app.scene.getNonDeletedElement(labelId)).toMatchObject({
      originalText: "Order approved",
      containerId: id,
    });
    expect(h.state.viewBackgroundColor).toBe(red);
  });

  describe.each([CaptureUpdateAction.NEVER, CaptureUpdateAction.IMMEDIATELY])(
    "host label changes captured with %s",
    (captureUpdate) => {
      it.each([
        { operation: "detach", content: "", size: 200 },
        { operation: "rebind", content: "", size: 200 },
        { operation: "detach", content: "Host label", size: 200 },
        { operation: "rebind", content: "Host label", size: 200 },
        { operation: "rebind", content: "Host label", size: 10 },
      ])(
        "handles $operation of a label with content $content on a $size px shape",
        async ({ operation, content, size }) => {
          await render(<Excalidraw handleKeyboardGlobally />);
          const target = UI.createElement("rectangle", {
            x: 450,
            y: 200,
            width: 200,
            height: 200,
          });
          const { container, editor, originalColor } = await openEmptyLabel(
            size,
          );
          if (content) {
            updateTextEditor(editor, content);
          }
          const labelId = h.state.editingTextElement!.id;
          const targetId = operation === "rebind" ? target.id : null;
          const reference = { id: labelId, type: "text" } as const;
          const undoDepth = h.history.undoStack.length;

          act(() =>
            h.app.updateScene({
              elements: h.app.scene.getElementsIncludingDeleted().map((el) => {
                if (el.id === labelId && el.type === "text") {
                  return newElementWith(el, { containerId: targetId });
                }
                if (el.id === container.id) {
                  return newElementWith(el, { boundElements: null });
                }
                if (el.id === targetId) {
                  return newElementWith(el, { boundElements: [reference] });
                }
                return el;
              }),
              captureUpdate,
            }),
          );
          if (editor.isConnected) {
            Keyboard.exitTextEditor(editor);
          }
          expect(h.state.editingTextElement).toBeNull();

          const expectHostScene = () => {
            for (const get of [
              (id: string) => h.app.scene.getNonDeletedElement(id),
              (id: string) => h.store.snapshot.elements.get(id),
            ]) {
              if (content) {
                expect(get(labelId)).toMatchObject({
                  originalText: content,
                  containerId: targetId,
                  isDeleted: false,
                });
              } else {
                expect(get(labelId)?.isDeleted).not.toBe(false);
              }
              expect(get(container.id)).toMatchObject({
                width: size,
                height: size,
              });
              expect(get(container.id)?.boundElements ?? []).toEqual([]);
              expect(get(target.id)?.boundElements ?? []).toEqual(
                content && targetId ? [reference] : [],
              );
            }
          };
          expectHostScene();
          act(() =>
            h.app.actionManager.executeAction(
              actionChangeViewBackgroundColor,
              "api",
              { viewBackgroundColor: red },
            ),
          );
          Keyboard.undo();
          expect(h.state.viewBackgroundColor).toBe(originalColor);
          expectHostScene();

          if (content && captureUpdate === CaptureUpdateAction.IMMEDIATELY) {
            expect(h.history.undoStack).toHaveLength(undoDepth + 1);
            Keyboard.undo();
            expect(h.app.scene.getNonDeletedElement(labelId)).toBeNull();
            expect(
              h.app.scene.getNonDeletedElement(target.id)?.boundElements ?? [],
            ).toEqual([]);
            expect(h.state.viewBackgroundColor).toBe(originalColor);
            Keyboard.redo();
            expectHostScene();
          }
          Keyboard.redo();
          expect(h.state.viewBackgroundColor).toBe(red);
          expectHostScene();
        },
      );
    },
  );

  it.each(["remove", "soft-delete"])(
    "cleans up the empty label when the host invalidates its container: %s",
    async (operation) => {
      await render(<Excalidraw handleKeyboardGlobally />);
      const { container, editor } = await openEmptyLabel(10);
      const containerId = container.id;
      const labelId = h.state.editingTextElement!.id;

      act(() => {
        h.app.updateScene({
          elements: h.app.scene.getElementsIncludingDeleted().flatMap((el) => {
            if (el.id !== containerId) {
              return [el];
            }
            return operation === "remove"
              ? []
              : [newElementWith(el, { isDeleted: true })];
          }),
          captureUpdate: CaptureUpdateAction.NEVER,
        });
      });
      if (editor.isConnected) {
        Keyboard.exitTextEditor(editor);
      }

      expect(h.state.editingTextElement).toBeNull();
      expect(h.app.scene.getNonDeletedElements()).toEqual([]);
      expect(h.store.snapshot.elements.get(labelId)?.isDeleted).not.toBe(false);
    },
  );

  it.each(["remove", "soft-delete"])(
    "keeps a nonempty label after host container %s and background undo",
    async (operation) => {
      await render(<Excalidraw handleKeyboardGlobally />);
      const { container, editor, originalColor } = await openEmptyLabel(10);
      const containerId = container.id;
      const content = "Retained label";
      updateTextEditor(editor, content);
      const labelId = h.state.editingTextElement!.id;
      const undoDepth = h.history.undoStack.length;

      act(() =>
        h.app.updateScene({
          elements: h.app.scene.getElementsIncludingDeleted().flatMap((el) => {
            if (el.id !== containerId) {
              return [el];
            }
            return operation === "remove"
              ? []
              : [newElementWith(el, { isDeleted: true })];
          }),
          captureUpdate: CaptureUpdateAction.NEVER,
        }),
      );
      if (editor.isConnected) {
        Keyboard.exitTextEditor(editor);
      }
      expect(h.state.editingTextElement).toBeNull();
      expect(h.history.undoStack).toHaveLength(undoDepth);

      act(() =>
        h.app.actionManager.executeAction(
          actionChangeViewBackgroundColor,
          "api",
          {
            viewBackgroundColor: red,
          },
        ),
      );
      for (const [move, color] of [
        [Keyboard.undo, originalColor],
        [Keyboard.redo, red],
      ] as const) {
        move();
        expect(h.state.viewBackgroundColor).toBe(color);
        expect(h.app.scene.getNonDeletedElement(containerId)).toBeNull();
        expect(h.app.scene.getNonDeletedElement(labelId)).toMatchObject({
          originalText: content,
          containerId: null,
        });
        expect(h.store.snapshot.elements.get(labelId)).toMatchObject({
          originalText: content,
          containerId: null,
        });
      }
    },
  );

  it.each([CaptureUpdateAction.NEVER, CaptureUpdateAction.IMMEDIATELY])(
    "restores the host's revised draft text when undoing local input after %s",
    async (captureUpdate) => {
      await render(<Excalidraw handleKeyboardGlobally />);
      const { container, editor } = await openEmptyLabel(10);
      updateTextEditor(editor, "Before host revision");
      const labelId = h.state.editingTextElement!.id;
      const revision = "Host revision";
      const localText = "Local edit after host revision";
      const undoDepth = h.history.undoStack.length;

      act(() =>
        h.app.updateScene({
          elements: h.app.scene
            .getElementsIncludingDeleted()
            .map((el) =>
              el.id === labelId && el.type === "text"
                ? newElementWith(el, { originalText: revision, text: revision })
                : el,
            ),
          captureUpdate,
        }),
      );
      expect(editor.isConnected).toBe(true);
      updateTextEditor(editor, localText);
      act(() =>
        h.app.actionManager.executeAction(
          actionChangeViewBackgroundColor,
          "api",
          {
            viewBackgroundColor: red,
          },
        ),
      );
      expect(h.store.snapshot.elements.get(labelId)).toMatchObject({
        originalText: revision,
        containerId: container.id,
      });
      Keyboard.exitTextEditor(editor);

      const expectBoundText = (originalText: string) => {
        expect(h.app.scene.getNonDeletedElement(labelId)).toMatchObject({
          originalText,
          containerId: container.id,
        });
        expect(
          h.app.scene.getNonDeletedElement(container.id)?.boundElements,
        ).toContainEqual({
          id: labelId,
          type: "text",
        });
      };
      expectBoundText(localText);
      Keyboard.undo();
      expectBoundText(revision);
      expect(h.state.viewBackgroundColor).toBe(red);
      expect(h.history.undoStack).toHaveLength(
        undoDepth +
          1 +
          Number(captureUpdate === CaptureUpdateAction.IMMEDIATELY),
      );
      Keyboard.redo();
      expectBoundText(localText);
    },
  );

  it("clears the reverse binding when the host removes its published label", async () => {
    await render(<Excalidraw handleKeyboardGlobally />);
    const { container, editor } = await openEmptyLabel();
    const id = container.id;
    updateTextEditor(editor, "Draft text");
    const labelId = h.state.editingTextElement!.id;
    const hostText = "Host text";
    act(() =>
      h.app.updateScene({
        elements: h.app.scene
          .getElementsIncludingDeleted()
          .map((el) =>
            el.id === labelId && el.type === "text"
              ? newElementWith(el, { originalText: hostText, text: hostText })
              : el,
          ),
        captureUpdate: CaptureUpdateAction.NEVER,
      }),
    );
    expect(h.store.snapshot.elements.get(labelId)?.isDeleted).toBe(false);

    act(() =>
      h.app.updateScene({
        elements: h.app.scene
          .getElementsIncludingDeleted()
          .filter((el) => el.id !== labelId)
          .map((el) =>
            el.id === id ? newElementWith(el, { boundElements: null }) : el,
          ),
        captureUpdate: CaptureUpdateAction.NEVER,
      }),
    );
    expect(editor.isConnected).toBe(false);
    expect(h.store.snapshot.elements.get(labelId)?.isDeleted).toBe(true);
    expect(h.app.scene.getNonDeletedElement(id)?.boundElements ?? []).toEqual(
      [],
    );
    expect(h.store.snapshot.elements.get(id)?.boundElements ?? []).toEqual([]);
  });

  it("keeps a host-detached nonempty label through background undo and redo", async () => {
    await render(<Excalidraw handleKeyboardGlobally />);
    const { container, editor, originalColor } = await openEmptyLabel(10);
    const containerId = container.id;
    updateTextEditor(editor, "Detached text");
    const labelId = h.state.editingTextElement!.id;

    act(() => {
      h.app.updateScene({
        elements: h.app.scene.getElementsIncludingDeleted().map((el) => {
          if (el.id === labelId && el.type === "text") {
            return newElementWith(el, { containerId: null });
          }
          return el.id === containerId
            ? newElementWith(el, { boundElements: null })
            : el;
        }),
        captureUpdate: CaptureUpdateAction.NEVER,
      });
    });
    if (editor.isConnected) {
      Keyboard.exitTextEditor(editor);
    }

    const expected = { containerId: null, originalText: "Detached text" };
    expect(h.app.scene.getNonDeletedElement(labelId)).toMatchObject(expected);
    expect(h.store.snapshot.elements.get(labelId)).toMatchObject(expected);

    act(() =>
      h.app.actionManager.executeAction(
        actionChangeViewBackgroundColor,
        "api",
        {
          viewBackgroundColor: red,
        },
      ),
    );
    for (const [apply, color] of [
      [() => Keyboard.undo(), originalColor],
      [() => Keyboard.redo(), red],
    ] as const) {
      apply();
      expect(h.state.viewBackgroundColor).toBe(color);
      expect(h.app.scene.getNonDeletedElement(labelId)).toMatchObject(expected);
      expect(
        h.app.scene.getNonDeletedElement(containerId)?.boundElements ?? [],
      ).toEqual([]);
    }
  });
});

describe.each([false, true])(
  "with an increment subscriber: %s",
  (subscribe) => {
    beforeEach(async () => {
      await render(
        <Excalidraw
          handleKeyboardGlobally
          onIncrement={subscribe ? vi.fn() : undefined}
        />,
      );
    });

    it("undoes an explicit update to the committed color across React batches", async () => {
      const { editor, expectScene, originalColor } = await openEmptyLabel();
      const undoDepth = h.history.undoStack.length;
      act(() => setBackground(red, CaptureUpdateAction.EVENTUALLY));
      expect(h.state.viewBackgroundColor).toBe(red);
      expect(h.store.snapshot.appState.viewBackgroundColor).toBe(originalColor);

      act(() => setBackground(blue, CaptureUpdateAction.IMMEDIATELY));
      Keyboard.exitTextEditor(editor);
      expect(h.history.undoStack).toHaveLength(undoDepth + 1);
      expectScene(blue);
      Keyboard.undo();
      expectScene(originalColor);
      expect(h.history.undoStack).toHaveLength(undoDepth);
      Keyboard.redo();
      expectScene(blue);
    });

    it("captures a canvas action that confirms a transient background color", async () => {
      const { container, editor, expectScene, originalColor } =
        await openEmptyLabel();
      const undoDepth = h.history.undoStack.length;
      act(() => setBackground(red, CaptureUpdateAction.EVENTUALLY));
      expect(h.state.viewBackgroundColor).toBe(red);
      expect(h.store.snapshot.appState.viewBackgroundColor).toBe(originalColor);

      act(() =>
        h.app.actionManager.executeAction(
          actionChangeViewBackgroundColor,
          "api",
          { viewBackgroundColor: red },
        ),
      );
      expect(h.store.snapshot.appState.viewBackgroundColor).toBe(red);
      Keyboard.exitTextEditor(editor);
      expectScene(red);
      expect(h.history.undoStack).toHaveLength(undoDepth + 1);
      Keyboard.undo();
      expectScene(originalColor);
      Keyboard.redo();
      expect(h.state.viewBackgroundColor).toBe(red);
      expect(h.app.scene.getNonDeletedElement(container.id)).toMatchObject({
        width: 200,
        height: 200,
      });
    });

    it.each([CaptureUpdateAction.NEVER, CaptureUpdateAction.IMMEDIATELY])(
      "captures a newer revision that confirms an independent transient move with %s",
      async (captureUpdate) => {
        const remote = UI.createElement("rectangle", {
          x: 450,
          y: 450,
          width: 100,
          height: 100,
        });
        const { editor } = await openEmptyLabel();
        const undoDepth = h.history.undoStack.length;
        const committed = () => h.store.snapshot.elements.get(remote.id);
        const live = () => h.app.scene.getNonDeletedElement(remote.id)!;
        reviseElement(remote.id, CaptureUpdateAction.EVENTUALLY, { x: 470 });
        expect(live().x).toBe(470);
        expect(committed()?.x).toBe(450);

        reviseElement(remote.id, captureUpdate, {});
        expect(committed()).toMatchObject({
          x: 470,
          version: live().version,
          versionNonce: live().versionNonce,
        });
        const durable = captureUpdate === CaptureUpdateAction.IMMEDIATELY;
        expect(h.history.undoStack).toHaveLength(undoDepth + Number(durable));
        Keyboard.exitTextEditor(editor);
        if (durable) {
          Keyboard.undo();
          expect(live().x).toBe(450);
          Keyboard.redo();
          expect(live().x).toBe(470);
        }
      },
    );

    it("keeps a confirmed remote move through label resize undo and redo", async () => {
      const remote = UI.createElement("rectangle", {
        x: 450,
        y: 450,
        width: 100,
        height: 100,
      });
      const { container, editor } = await openEmptyLabel(10);
      reviseElement(remote.id, CaptureUpdateAction.EVENTUALLY, { x: 470 });
      reviseElement(remote.id, CaptureUpdateAction.NEVER, {});
      Keyboard.exitTextEditor(editor);
      const live = (id: string) => h.app.scene.getNonDeletedElement(id);
      const { width, height } = live(container.id)!;
      expect({ width, height }).not.toEqual({ width: 10, height: 10 });

      Keyboard.undo();
      expect(live(container.id)).toMatchObject({ width: 10, height: 10 });
      expect(live(remote.id)?.x).toBe(470);
      Keyboard.redo();
      expect(live(container.id)).toMatchObject({ width, height });
      expect(live(remote.id)?.x).toBe(470);
    });

    it("preserves an explicit capture before a same-batch NEVER and label exit", async () => {
      const { editor, expectScene, originalColor } = await openEmptyLabel();
      const undoDepth = h.history.undoStack.length;
      act(() => {
        setBackground(red, CaptureUpdateAction.IMMEDIATELY);
        setBackground(blue, CaptureUpdateAction.NEVER);
        Keyboard.exitTextEditor(editor);
      });
      expectScene(blue);
      expect(h.store.snapshot.appState.viewBackgroundColor).toBe(blue);
      expect(h.history.undoStack).toHaveLength(undoDepth + 1);
      Keyboard.undo();
      expectScene(originalColor);
      expect(h.history.undoStack).toHaveLength(undoDepth);
      Keyboard.redo();
      expectScene(red);
    });

    it("lets a same-batch NEVER supersede a pending canvas action", async () => {
      const { container, editor, expectScene } = await openEmptyLabel();
      const undoDepth = h.history.undoStack.length;
      act(() => {
        h.app.actionManager.executeAction(
          actionChangeViewBackgroundColor,
          "api",
          {
            viewBackgroundColor: red,
          },
        );
        setBackground(blue, CaptureUpdateAction.NEVER);
      });
      Keyboard.exitTextEditor(editor);
      expectScene(blue);
      expect(h.history.undoStack).toHaveLength(undoDepth);
      Keyboard.undo();
      expect(h.state.viewBackgroundColor).toBe(blue);
      expect(h.app.scene.getNonDeletedElement(container.id)).toBeNull();
      Keyboard.redo();
      expectScene(blue);
    });

    it.each([CaptureUpdateAction.EVENTUALLY, undefined])(
      "redoes the final canvas color after a same-batch API update with capture mode %s",
      async (captureUpdate) => {
        const { editor, expectScene, originalColor } = await openEmptyLabel();
        const undoDepth = h.history.undoStack.length;
        act(() => {
          h.app.actionManager.executeAction(
            actionChangeViewBackgroundColor,
            "api",
            { viewBackgroundColor: red },
          );
          h.app.updateScene({
            appState: { viewBackgroundColor: blue },
            captureUpdate,
          });
        });
        expect(h.state.viewBackgroundColor).toBe(blue);
        expect(h.store.snapshot.appState.viewBackgroundColor).toBe(blue);
        Keyboard.exitTextEditor(editor);
        expect(h.history.undoStack).toHaveLength(undoDepth + 1);
        expectScene(blue);
        Keyboard.undo();
        expectScene(originalColor);
        Keyboard.redo();
        expectScene(blue);
      },
    );

    it("keeps draft geometry out of an explicit mixed scene capture", async () => {
      const { container, editor, expectScene, originalColor } =
        await openEmptyLabel(10);
      const { width, height } = h.app.scene.getNonDeletedElement(container.id)!;
      const undoDepth = h.history.undoStack.length;
      act(() => {
        h.app.updateScene({
          elements: h.app.scene
            .getElementsIncludingDeleted()
            .map((el) =>
              el.id === container.id ? newElementWith(el, { opacity: 50 }) : el,
            ),
          appState: { viewBackgroundColor: blue },
          captureUpdate: CaptureUpdateAction.IMMEDIATELY,
        });
      });
      expect(h.store.snapshot.elements.get(container.id)).toMatchObject({
        width: 10,
        height: 10,
        opacity: 50,
      });
      Keyboard.exitTextEditor(editor);
      expectScene(blue, { width, height });
      expect(h.history.undoStack).toHaveLength(undoDepth + 2);
      Keyboard.undo();
      expectScene(blue);
      expect(h.app.scene.getNonDeletedElement(container.id)?.opacity).toBe(50);
      Keyboard.undo();
      expectScene(originalColor);
      expect(h.app.scene.getNonDeletedElement(container.id)?.opacity).toBe(
        container.opacity,
      );
      Keyboard.redo();
      expectScene(blue);
      expect(h.app.scene.getNonDeletedElement(container.id)?.opacity).toBe(50);
      Keyboard.redo();
      expectScene(blue, { width, height });
    });
  },
);

describe("explicit captures during a label draft", () => {
  it.each([false, true])(
    "undoes the batch-end canvas action before the explicit scene capture (mixed state: %s)",
    async (mixedState) => {
      const onIncrement = vi.fn<(increment: StoreIncrement) => void>();
      await render(
        <Excalidraw handleKeyboardGlobally onIncrement={onIncrement} />,
      );
      const remote = UI.createElement("rectangle", {
        x: 450,
        y: 450,
        width: 100,
        height: 100,
      });
      const { container, editor, originalColor } = await openEmptyLabel();
      const originalName = h.state.name;
      const nextName = mixedState ? "Updated scene" : originalName;
      const undoDepth = h.history.undoStack.length;
      onIncrement.mockClear();
      act(() => {
        h.app.actionManager.executeAction(
          actionChangeViewBackgroundColor,
          "api",
          {
            viewBackgroundColor: red,
          },
        );
        h.app.updateScene({
          elements: h.app.scene
            .getElementsIncludingDeleted()
            .map((element) =>
              element.id === remote.id
                ? newElementWith(element, { x: 470 })
                : element,
            ),
          appState: mixedState ? { name: nextName } : undefined,
          captureUpdate: CaptureUpdateAction.IMMEDIATELY,
        });
      });
      const expectFrame = (
        x: number,
        background: string,
        name: typeof originalName,
      ) => {
        expect(h.app.scene.getNonDeletedElement(remote.id)?.x).toBe(x);
        expect(h.app.scene.getNonDeletedElement(container.id)).toMatchObject({
          width: 200,
          height: 200,
        });
        expect(h.state.viewBackgroundColor).toBe(background);
        expect(h.state.name).toBe(name);
      };

      expectFrame(470, red, nextName);
      Keyboard.exitTextEditor(editor);
      Keyboard.undo();
      expectFrame(470, originalColor, nextName);
      Keyboard.undo();
      expectFrame(450, originalColor, originalName);
      Keyboard.redo();
      expectFrame(470, originalColor, nextName);
      Keyboard.redo();
      expectFrame(470, red, nextName);
      expect(h.history.undoStack).toHaveLength(undoDepth + 2);
      const durable = onIncrement.mock.calls
        .map(([increment]) => increment)
        .filter(StoreIncrement.isDurable);
      expect(durable[0].change.elements[remote.id]?.x).toBe(470);
      expect(durable[1].change.appState.viewBackgroundColor).toBe(red);
    },
  );

  it.each([CaptureUpdateAction.NEVER, CaptureUpdateAction.IMMEDIATELY])(
    "confirms already visible container opacity in a newer revision with %s",
    async (captureUpdate) => {
      await render(<Excalidraw handleKeyboardGlobally />);
      const { container, editor } = await openEmptyLabel(10);
      const live = () => h.app.scene.getNonDeletedElement(container.id)!;
      const committed = () => h.store.snapshot.elements.get(container.id)!;
      const undoDepth = h.history.undoStack.length;
      reviseElement(container.id, CaptureUpdateAction.EVENTUALLY, {
        opacity: 50,
      });
      expect(live().opacity).toBe(50);
      expect(committed().opacity).toBe(100);

      reviseElement(container.id, captureUpdate, {});
      expect(committed().opacity).toBe(50);
      expect(h.history.undoStack).toHaveLength(
        undoDepth + Number(captureUpdate === CaptureUpdateAction.IMMEDIATELY),
      );
      Keyboard.exitTextEditor(editor);
    },
  );

  it("keeps confirmed remote opacity through label resize undo and redo", async () => {
    await render(<Excalidraw handleKeyboardGlobally />);
    const { container, editor } = await openEmptyLabel(10);
    const live = () => h.app.scene.getNonDeletedElement(container.id)!;
    reviseElement(container.id, CaptureUpdateAction.EVENTUALLY, {
      opacity: 50,
    });
    reviseElement(container.id, CaptureUpdateAction.NEVER, {});
    Keyboard.exitTextEditor(editor);
    const { width, height } = live();
    expect({ width, height }).not.toEqual({ width: 10, height: 10 });
    Keyboard.undo();
    expect(live()).toMatchObject({ width: 10, height: 10, opacity: 50 });
    Keyboard.redo();
    expect(live()).toMatchObject({ width, height, opacity: 50 });
  });

  it("commits consecutive bigint metadata updates during a label draft", async () => {
    await render(<Excalidraw handleKeyboardGlobally />);
    const { container, editor } = await openEmptyLabel();
    const undoDepth = h.history.undoStack.length;
    for (const id of [9007199254740993n, 9007199254740994n]) {
      reviseElement(container.id, CaptureUpdateAction.NEVER, {
        customData: { id },
      });
      expect(
        h.app.scene.getNonDeletedElement(container.id)?.customData?.id,
      ).toBe(id);
      expect(h.store.snapshot.elements.get(container.id)?.customData?.id).toBe(
        id,
      );
    }
    Keyboard.exitTextEditor(editor);
    expect(h.history.undoStack).toHaveLength(undoDepth);
  });
});

describe.each([CaptureUpdateAction.IMMEDIATELY, CaptureUpdateAction.NEVER])(
  "captures an arrow binding during a label draft with %s",
  (captureUpdate) => {
    describe.each([true, false])(
      "with an increment subscriber: %s",
      (subscribe) => {
        it.each([
          { input: "", exitInBatch: false },
          { input: "Draft label", exitInBatch: false },
          { input: "", exitInBatch: true },
          { input: "Draft label", exitInBatch: true },
        ])(
          "restores geometry and bindings for $input with same-batch exit: $exitInBatch",
          async ({ input, exitInBatch }) => {
            const onIncrement = vi.fn<(increment: StoreIncrement) => void>();
            await render(
              <Excalidraw
                handleKeyboardGlobally
                onIncrement={subscribe ? onIncrement : undefined}
              />,
            );
            const { container, editor } = await openEmptyLabel(10);
            if (input) {
              updateTextEditor(editor, input);
            }
            const labelId = h.state.editingTextElement!.id;
            const draftBinding = { type: "text", id: labelId } as const;
            const arrow = API.createElement({
              type: "arrow",
              x: 300,
              y: 300,
              endBinding: {
                elementId: container.id,
                mode: "inside",
                fixedPoint: [0.5, 0.8],
              },
            });
            const arrowBinding = { type: "arrow", id: arrow.id } as const;
            const liveContainer = () =>
              h.app.scene.getNonDeletedElement(container.id)!;
            const committedContainer = () =>
              h.store.snapshot.elements.get(container.id)!;
            const originalGeometry = { width: 10, height: 10 };
            const undoDepth = h.history.undoStack.length;
            expect(liveContainer().boundElements).toContainEqual(draftBinding);
            onIncrement.mockClear();

            act(() => {
              h.app.updateScene({
                elements: [
                  ...h.app.scene.getElementsIncludingDeleted().map((element) =>
                    element.id === container.id
                      ? newElementWith(element, {
                          boundElements: [
                            ...(element.boundElements ?? []),
                            arrowBinding,
                          ],
                        })
                      : element,
                  ),
                  arrow,
                ],
                captureUpdate,
              });
              if (exitInBatch) {
                Keyboard.exitTextEditor(editor);
              }
            });

            const durable = captureUpdate === CaptureUpdateAction.IMMEDIATELY;
            if (subscribe) {
              const [[increment]] = onIncrement.mock.calls;
              expect(StoreIncrement.isDurable(increment)).toBe(durable);
              const { elements } = increment.change;
              expect(elements[container.id]).toMatchObject({
                ...originalGeometry,
                boundElements: [arrowBinding],
              });
              expect(elements[arrow.id]).toMatchObject({
                endBinding: { elementId: container.id },
              });
              expect(elements[labelId]).toBeUndefined();
            }

            if (!exitInBatch) {
              expect(h.history.undoStack).toHaveLength(
                undoDepth + Number(durable),
              );
              expect(committedContainer()).toMatchObject({
                ...originalGeometry,
                boundElements: [arrowBinding],
              });
              expect(liveContainer().boundElements).toEqual([
                draftBinding,
                arrowBinding,
              ]);
              expect(committedContainer().version).toBeLessThan(
                liveContainer().version,
              );
              expect(committedContainer().versionNonce).not.toBe(
                liveContainer().versionNonce,
              );
              Keyboard.exitTextEditor(editor);
            }

            const { width, height } = liveContainer();
            const submittedBindings = input
              ? [draftBinding, arrowBinding]
              : [arrowBinding];
            expect({ width, height }).not.toEqual(originalGeometry);
            expect(liveContainer().boundElements).toEqual(submittedBindings);
            expect(committedContainer().boundElements).toEqual(
              submittedBindings,
            );
            expect(h.history.undoStack).toHaveLength(
              undoDepth + Number(durable) + 1,
            );

            Keyboard.undo();
            expect(liveContainer()).toMatchObject({
              ...originalGeometry,
              boundElements: [arrowBinding],
            });
            expect(h.app.scene.getNonDeletedElement(labelId)).toBeNull();
            expect(h.app.scene.getNonDeletedElement(arrow.id)).toMatchObject({
              endBinding: { elementId: container.id },
            });
            expect(h.history.undoStack).toHaveLength(
              undoDepth + Number(durable),
            );

            Keyboard.redo();
            expect(liveContainer()).toMatchObject({ width, height });
            expect(liveContainer().boundElements).toHaveLength(
              submittedBindings.length,
            );
            expect(liveContainer().boundElements).toEqual(
              expect.arrayContaining(submittedBindings),
            );
            expect(h.app.scene.getNonDeletedElement(arrow.id)).toMatchObject({
              endBinding: { elementId: container.id },
            });
            if (input) {
              expect(h.app.scene.getNonDeletedElement(labelId)).toMatchObject({
                originalText: input,
                containerId: container.id,
              });
            } else {
              expect(h.app.scene.getNonDeletedElement(labelId)).toBeNull();
            }
          },
        );
      },
    );
  },
);

describe("host revisions captured by a canvas action during label editing", () => {
  const changeBackground = () =>
    h.app.actionManager.executeAction(actionChangeViewBackgroundColor, "api", {
      viewBackgroundColor: red,
    });

  it.each([false, true])(
    "captures the first public label mutation with the canvas (subscriber: %s)",
    async (subscribe) => {
      const onIncrement = vi.fn<(increment: StoreIncrement) => void>();
      await render(
        <Excalidraw
          handleKeyboardGlobally
          onIncrement={subscribe ? onIncrement : undefined}
        />,
      );
      const { container, editor } = await openEmptyLabel();
      const label = h.app.scene.getNonDeletedElement(
        h.state.editingTextElement!.id,
      );
      if (label?.type !== "text") {
        throw new Error("Missing draft label");
      }
      const binding = { id: label.id, type: "text" } as const;
      const previous = h.store.snapshot;
      const depth = h.history.undoStack.length;
      onIncrement.mockClear();
      const hostText = "First host revision";
      act(() =>
        h.app.mutateElement(label, { originalText: hostText, text: hostText }),
      );
      expect(h.store.snapshot.elements.has(label.id)).toBe(false);
      act(changeBackground);

      const expectHostLabel = (snapshot: typeof previous) => {
        expect(snapshot.elements.get(label.id)).toMatchObject({
          isDeleted: false,
          originalText: hostText,
          containerId: container.id,
        });
        expect(snapshot.elements.get(container.id)?.boundElements).toEqual([
          binding,
        ]);
      };
      expectHostLabel(h.store.snapshot);
      if (subscribe) {
        const [increment] = onIncrement.mock.calls
          .map(([item]) => item)
          .filter(StoreIncrement.isDurable);
        expectHostLabel(previous.applyChange(increment.change));
      }

      const localText = "Local input";
      updateTextEditor(editor, localText);
      Keyboard.exitTextEditor(editor);
      expect(h.history.undoStack).toHaveLength(depth + 2);
      Keyboard.undo();
      expectHostLabel(h.store.snapshot);
      expect(h.app.scene.getNonDeletedElement(label.id)).toMatchObject({
        originalText: hostText,
      });
      expect(h.state.viewBackgroundColor).toBe(red);
      Keyboard.redo();
      expect(h.app.scene.getNonDeletedElement(label.id)).toMatchObject({
        originalText: localText,
        containerId: container.id,
      });
    },
  );

  it.each([
    { hostText: "", sameBatch: false, subscribe: false },
    { hostText: "Revised by the host", sameBatch: false, subscribe: true },
    { hostText: "", sameBatch: true, subscribe: true },
    { hostText: "Revised by the host", sameBatch: true, subscribe: false },
  ])(
    "undoes local input to host text $hostText (same batch: $sameBatch)",
    async ({ hostText, sameBatch, subscribe }) => {
      const onIncrement = vi.fn<(increment: StoreIncrement) => void>();
      await render(
        <Excalidraw
          handleKeyboardGlobally
          onIncrement={subscribe ? onIncrement : undefined}
        />,
      );
      const { container, editor, originalColor } = await openEmptyLabel();
      const labelId = h.state.editingTextElement!.id;
      const binding = { id: labelId, type: "text" } as const;
      const revise = (text: string, captureUpdate: CaptureUpdateActionType) =>
        h.app.updateScene({
          elements: h.app.scene.getElementsIncludingDeleted().map((element) => {
            if (element.id === labelId && element.type === "text") {
              return newElementWith(element, { originalText: text, text });
            }
            return element.id === container.id
              ? newElementWith(element, { boundElements: [binding] })
              : element;
          }),
          captureUpdate,
        });
      act(() => revise("Published label", CaptureUpdateAction.NEVER));
      const published = h.store.snapshot;
      const depth = h.history.undoStack.length;
      onIncrement.mockClear();
      const reviseHost = () => revise(hostText, CaptureUpdateAction.EVENTUALLY);
      if (sameBatch) {
        act(() => {
          reviseHost();
          changeBackground();
        });
      } else {
        act(reviseHost);
        expect(h.app.scene.getNonDeletedElement(labelId)).toMatchObject({
          originalText: hostText,
        });
        expect(h.store.snapshot.elements.get(labelId)).toMatchObject({
          originalText: "Published label",
        });
        act(changeBackground);
      }
      expect(h.store.snapshot.elements.get(labelId)).toMatchObject({
        originalText: hostText,
        containerId: container.id,
      });
      expect(
        h.store.snapshot.elements.get(container.id)?.boundElements,
      ).toEqual([binding]);
      expect(h.history.undoStack).toHaveLength(depth + 1);

      const localText = "Subsequent local input";
      updateTextEditor(editor, localText);
      Keyboard.exitTextEditor(editor);
      expect(h.history.undoStack).toHaveLength(depth + 2);
      if (subscribe) {
        const durable = onIncrement.mock.calls
          .map(([increment]) => increment)
          .filter(StoreIncrement.isDurable);
        expect(durable).toHaveLength(2);
        expect(durable[0].change.elements[labelId]).toMatchObject({
          originalText: hostText,
          containerId: container.id,
        });
        expect(durable[1].change.elements[labelId]).toMatchObject({
          originalText: localText,
          containerId: container.id,
        });
        const captured = published.applyChange(durable[0].change);
        const submitted = captured.applyChange(durable[1].change);
        for (const [snapshot, originalText] of [
          [captured, hostText],
          [submitted, localText],
        ] as const) {
          expect(snapshot.elements.get(labelId)).toMatchObject({
            isDeleted: false,
            originalText,
            containerId: container.id,
          });
          expect(snapshot.elements.get(container.id)?.boundElements).toEqual([
            binding,
          ]);
        }
      }

      Keyboard.undo();
      expect(h.app.scene.getNonDeletedElement(labelId)).toMatchObject({
        originalText: hostText,
        containerId: container.id,
      });
      expect(h.state.viewBackgroundColor).toBe(red);
      Keyboard.undo();
      expect(h.state.viewBackgroundColor).toBe(originalColor);
      expect(h.app.scene.getNonDeletedElement(labelId)).toMatchObject({
        originalText: "Published label",
      });
      Keyboard.redo();
      Keyboard.redo();
      expect(h.state.viewBackgroundColor).toBe(red);
      expect(h.app.scene.getNonDeletedElement(labelId)).toMatchObject({
        originalText: localText,
        containerId: container.id,
      });
      expect(
        h.app.scene.getNonDeletedElement(container.id)?.boundElements,
      ).toContainEqual(binding);
    },
  );

  it("preserves public element mutations through empty-label resize history", async () => {
    await render(<Excalidraw handleKeyboardGlobally />);
    const { container, editor, expectScene } = await openEmptyLabel(10);
    const live = () => h.app.scene.getNonDeletedElement(container.id)!;
    const depth = h.history.undoStack.length;
    act(() => h.app.mutateElement(live(), { opacity: 50 }));
    expect(live().opacity).toBe(50);
    expect(h.store.snapshot.elements.get(container.id)?.opacity).toBe(100);

    act(changeBackground);
    expect(h.store.snapshot.elements.get(container.id)).toMatchObject({
      opacity: 50,
      width: 10,
      height: 10,
    });
    Keyboard.exitTextEditor(editor);
    const { width, height } = live();
    expect({ width, height }).not.toEqual({ width: 10, height: 10 });
    expect(h.history.undoStack).toHaveLength(depth + 2);

    Keyboard.undo();
    expectScene(red);
    expect(live().opacity).toBe(50);
    Keyboard.redo();
    expectScene(red, { width, height });
    expect(live().opacity).toBe(50);
  });
});

describe("PR16 matrix: bound label and host writes", () => {
  const customData = { source: "host" };
  const localText = "Unsubmitted local input";
  const hostText = "Published host text";
  const modes = [
    "mutate",
    "default",
    "eventually",
    "never",
    "immediately",
  ] as const;
  type Mode = typeof modes[number];

  const captureMode = {
    default: undefined,
    eventually: CaptureUpdateAction.EVENTUALLY,
    never: CaptureUpdateAction.NEVER,
    immediately: CaptureUpdateAction.IMMEDIATELY,
  } as const;

  const readLabel = (id: string) => {
    const element = h.app.scene.getNonDeletedElement(id);
    if (!element || element.type !== "text") {
      throw new Error("Expected a live label");
    }
    return element;
  };
  const writeMetadata = (id: string, mode: Mode) => {
    if (mode === "mutate") {
      h.app.api.mutateElement(readLabel(id), { customData });
      return;
    }
    h.app.api.updateScene({
      elements: h.app.scene
        .getElementsIncludingDeleted()
        .map((el) => (el.id === id ? newElementWith(el, { customData }) : el)),
      captureUpdate: captureMode[mode],
    });
  };
  const writeHostBody = (id: string, text: string) =>
    h.app.api.updateScene({
      elements: h.app.scene
        .getElementsIncludingDeleted()
        .map((el) =>
          el.id === id && el.type === "text"
            ? newElementWith(el, { originalText: text, text })
            : el,
        ),
      captureUpdate: CaptureUpdateAction.NEVER,
    });
  const changeBackground = () =>
    h.app.actionManager.executeAction(actionChangeViewBackgroundColor, "api", {
      viewBackgroundColor: red,
    });

  it.each(modes)(
    "keeps metadata on the new draft until it is submitted (%s)",
    async (mode) => {
      const onIncrement = vi.fn<(increment: StoreIncrement) => void>();
      await render(
        <Excalidraw handleKeyboardGlobally onIncrement={onIncrement} />,
      );
      const { container, editor } = await openEmptyLabel(10);
      const id = h.state.editingTextElement!.id;
      const before = h.history.undoStack.length;
      const reverse = { id, type: "text" };
      const expectUnpublished = () => {
        const stored = h.store.snapshot.elements.get(id);
        matrixExpect.soft(!stored || stored.isDeleted).toBe(true);
        matrixExpect
          .soft(
            h.store.snapshot.elements.get(container.id)?.boundElements ?? [],
          )
          .not.toContainEqual(reverse);
      };

      act(() => writeMetadata(id, mode));
      expect(readLabel(id).customData).toEqual(customData);
      expectUnpublished();
      matrixExpect.soft(h.history.undoStack).toHaveLength(before);
      act(changeBackground);
      expectUnpublished();
      matrixExpect
        .soft(h.store.snapshot.elements.get(container.id))
        .toMatchObject({ width: 10, height: 10 });

      updateTextEditor(editor, localText);
      Keyboard.exitTextEditor(editor);
      const submittedShape = h.app.scene.getNonDeletedElement(container.id)!;
      const expectSubmitted = () => {
        for (const value of [
          h.app.scene.getNonDeletedElement(id),
          h.store.snapshot.elements.get(id),
        ]) {
          matrixExpect.soft(value).toMatchObject({
            originalText: localText,
            customData,
            containerId: container.id,
            isDeleted: false,
          });
        }
        for (const value of [
          h.app.scene.getNonDeletedElement(container.id),
          h.store.snapshot.elements.get(container.id),
        ]) {
          matrixExpect.soft(value).toMatchObject({
            width: submittedShape.width,
            height: submittedShape.height,
          });
          matrixExpect.soft(value?.boundElements).toContainEqual(reverse);
        }
      };
      expectSubmitted();
      matrixExpect.soft(h.history.undoStack).toHaveLength(before + 2);
      Keyboard.undo();
      matrixExpect.soft(h.app.scene.getNonDeletedElement(id)).toBeNull();
      matrixExpect
        .soft(h.app.scene.getNonDeletedElement(container.id))
        .toMatchObject({ width: 10, height: 10 });
      matrixExpect
        .soft(
          h.app.scene.getNonDeletedElement(container.id)?.boundElements ?? [],
        )
        .not.toContainEqual(reverse);
      expectUnpublished();
      expect(h.state.viewBackgroundColor).toBe(red);
      Keyboard.redo();
      expectSubmitted();
    },
  );

  describe.each([hostText, ""])("with host body %j", (body) => {
    it.each(modes)(
      "updates metadata without taking local input (%s)",
      async (mode) => {
        await render(<Excalidraw handleKeyboardGlobally />);
        const { editor, container } = await openEmptyLabel();
        const id = h.state.editingTextElement!.id;
        act(() => writeHostBody(id, hostText));
        if (body === "") {
          act(() => writeHostBody(id, ""));
        }
        expect(h.store.snapshot.elements.get(id)).toMatchObject({
          originalText: body,
          isDeleted: false,
        });
        updateTextEditor(editor, localText);
        act(() => writeMetadata(id, mode));
        act(changeBackground);
        const expectHostBody = () => {
          matrixExpect.soft(h.store.snapshot.elements.get(id)).toMatchObject({
            originalText: body,
            customData,
            containerId: container.id,
            isDeleted: false,
          });
          matrixExpect
            .soft(h.store.snapshot.elements.get(container.id)?.boundElements)
            .toContainEqual({ id, type: "text" });
        };
        expectHostBody();
        expect(readLabel(id)).toMatchObject({
          originalText: localText,
          customData,
        });
        Keyboard.exitTextEditor(editor);
        expect(readLabel(id)).toMatchObject({
          originalText: localText,
          customData,
        });
        Keyboard.undo();
        expectHostBody();
        matrixExpect
          .soft(readLabel(id))
          .toMatchObject({ originalText: body, customData });
        expect(h.state.viewBackgroundColor).toBe(red);
        Keyboard.redo();
        expect(readLabel(id)).toMatchObject({
          originalText: localText,
          customData,
        });
      },
    );
  });

  it("immediately captures a separate move without publishing the empty draft", async () => {
    const onIncrement = vi.fn<(increment: StoreIncrement) => void>();
    await render(
      <Excalidraw handleKeyboardGlobally onIncrement={onIncrement} />,
    );
    const independent = UI.createElement("diamond", {
      x: 470,
      y: 200,
      width: 30,
      height: 30,
    });
    const start = independent.x;
    const { container } = await openEmptyLabel();
    const id = h.state.editingTextElement!.id;
    const depth = h.history.undoStack.length;
    onIncrement.mockClear();
    act(() =>
      h.app.api.updateScene({
        elements: h.app.scene.getElementsIncludingDeleted().map((el) => {
          if (el.id === id) {
            return newElementWith(el, { customData });
          }
          return el.id === independent.id
            ? newElementWith(el, { x: start + 30 })
            : el;
        }),
        captureUpdate: CaptureUpdateAction.IMMEDIATELY,
      }),
    );
    const durable = onIncrement.mock.calls
      .map(([increment]) => increment)
      .filter(StoreIncrement.isDurable);
    expect(h.history.undoStack).toHaveLength(depth + 1);
    expect(durable).toHaveLength(1);
    expect(durable[0].change.elements[independent.id]?.x).toBe(start + 30);
    matrixExpect.soft(durable[0].change.elements[id]).toBeUndefined();
    matrixExpect.soft(h.store.snapshot.elements.get(id)).toBeUndefined();
    matrixExpect
      .soft(h.store.snapshot.elements.get(container.id)?.boundElements ?? [])
      .not.toContainEqual({ id, type: "text" });
    expect(h.store.snapshot.elements.get(independent.id)?.x).toBe(start + 30);
  });

  const insertionCases = [
    { change: "none", placeFirst: false },
    { change: "add", placeFirst: false },
    { change: "remove", placeFirst: false },
    { change: "reorder", placeFirst: false },
    { change: "reorder", placeFirst: true },
    { change: "field conflict", placeFirst: true },
    { change: "keep frame", placeFirst: false },
    { change: "delete frame", placeFirst: false },
  ] as const;

  it.each(insertionCases)(
    "preserves host $change through Shift insertion and Undo/Redo (onDuplicate placement: $placeFirst)",
    async ({ change, placeFirst }) => {
      let a = "";
      let b = "";
      let frameId = "";
      let labelId = "";
      let callbackRan = false;
      let hostOrder: string[] | undefined;
      let hostStroke = "";
      const addedId = "matrix-host-added";
      const isFrameCase = change === "keep frame" || change === "delete frame";
      const layerOrder = (elements: readonly ExcalidrawElement[]) =>
        elements.flatMap((el) => {
          if (el.isDeleted) {
            return [];
          }
          if (el.type === "ellipse") {
            return ["insert"];
          }
          if (el.id === a) {
            return ["A"];
          }
          if (el.id === b) {
            return ["B"];
          }
          return el.id === addedId ? ["host"] : [];
        });

      await render(
        <Excalidraw
          handleKeyboardGlobally
          onDuplicate={
            placeFirst
              ? (elements) => {
                  const duplicate = elements.find(
                    (el) => el.type === "ellipse",
                  )!;
                  return [
                    duplicate,
                    ...elements
                      .filter((el) => el.id !== duplicate.id)
                      .map((el) =>
                        change === "field conflict" && el.id === a
                          ? newElementWith(el, {
                              opacity: 60,
                              strokeColor: red,
                            })
                          : el,
                      ),
                  ];
                }
              : undefined
          }
          onChange={(elements, state) => {
            if (
              change === "none" ||
              change === "keep frame" ||
              callbackRan ||
              !labelId ||
              state.editingTextElement ||
              !elements.some((el) => el.id === labelId && !el.isDeleted) ||
              elements.some((el) => el.type === "ellipse" && !el.isDeleted)
            ) {
              return;
            }
            callbackRan = true;
            let next: ExcalidrawElement[] = [...elements];
            switch (change) {
              case "add":
                next.push(
                  API.createElement({
                    id: addedId,
                    type: "diamond",
                    x: 590,
                    y: 150,
                  }),
                );
                break;
              case "remove":
                next = next.filter((el) => el.id !== b);
                break;
              case "reorder": {
                const mover = { ...next.find((el) => el.id === b)! };
                next = next
                  .filter((el) => el.id !== b)
                  .map((el) => ({ ...el }));
                next.splice(
                  next.findIndex((el) => el.id === a),
                  0,
                  mover,
                );
                next = matrixSyncMovedIndices(
                  next,
                  new Map([[mover.id, mover]]),
                );
                break;
              }
              case "field conflict":
                next = next.map((el) =>
                  el.id === a ? newElementWith(el, { opacity: 80 }) : el,
                );
                break;
              case "delete frame":
                next = next.map((el) =>
                  el.id === frameId
                    ? newElementWith(el, { isDeleted: true })
                    : el,
                );
                break;
            }
            h.app.api.updateScene({
              elements: next,
              captureUpdate: CaptureUpdateAction.NEVER,
            });
            hostOrder = layerOrder(h.app.scene.getNonDeletedElements());
          }}
        />,
      );

      if (isFrameCase) {
        const frame = API.createElement({
          type: "frame",
          x: 300,
          y: 300,
          width: 150,
          height: 150,
        });
        frameId = frame.id;
        API.setElements([frame]);
      }
      const target = UI.createElement("diamond", {
        x: 480,
        y: 150,
        width: 25,
        height: 25,
      });
      a = target.id;
      hostStroke = target.strokeColor;
      b = UI.createElement("diamond", {
        x: 530,
        y: 150,
        width: 25,
        height: 25,
      }).id;
      const { container, editor } = await openEmptyLabel(10);
      labelId = h.state.editingTextElement!.id;
      updateTextEditor(editor, "Draft label");

      const readState = () => {
        const live = h.app.scene.getNonDeletedElements();
        const stored = matrixOrderByFractionalIndex([
          ...h.store.snapshot.elements.values(),
        ]);
        const state = (elements: readonly ExcalidrawElement[]) => {
          const insert = elements.find(
            (el) => el.type === "ellipse" && !el.isDeleted,
          );
          const label = elements.find(
            (el) => el.id === labelId && el.type === "text" && !el.isDeleted,
          );
          const existing = elements.find((el) => el.id === a && !el.isDeleted);
          return {
            order: layerOrder(elements),
            frame: insert?.frameId ?? null,
            hasOwner: frameId
              ? elements.some((el) => el.id === frameId && !el.isDeleted)
              : false,
            body: label?.type === "text" ? label.originalText : undefined,
            binding: elements
              .find((el) => el.id === container.id)
              ?.boundElements?.some((binding) => binding.id === labelId),
            stroke: existing?.strokeColor,
            opacity: existing?.opacity,
          };
        };
        return { live: state(live), store: state(stored) };
      };

      const atInsert = await dropSceneAndUndoAtFirstUpdate(
        ellipseSceneFile(),
        "ellipse",
        readState,
        true,
      );
      const afterUndo = readState();
      Keyboard.redo();
      const afterRedo = readState();

      const hostLayerOrder =
        change === "reorder"
          ? ["B", "A"]
          : change === "remove"
          ? ["A"]
          : change === "add"
          ? ["A", "B", "host"]
          : ["A", "B"];
      const insertionOrder =
        placeFirst || isFrameCase
          ? ["insert", ...hostLayerOrder]
          : change === "add"
          ? ["A", "B", "insert", "host"]
          : [...hostLayerOrder, "insert"];
      const baseline = {
        order: hostLayerOrder,
        frame: null,
        hasOwner: change === "keep frame",
        body: "Draft label",
        binding: true,
        stroke: hostStroke,
        opacity: change === "field conflict" ? 80 : 100,
      };
      const inserted = {
        ...baseline,
        order: insertionOrder,
        frame: change === "keep frame" ? frameId : null,
        stroke: change === "field conflict" ? red : hostStroke,
      };
      const shouldInvoke = change !== "none" && change !== "keep frame";
      expect(callbackRan).toBe(shouldInvoke);
      if (shouldInvoke) {
        expect(hostOrder).toEqual(hostLayerOrder);
      }
      if (change === "add") {
        // This row exercises membership. Explicit placement is exercised by reorder and field conflict.
        for (const item of [
          atInsert.live,
          atInsert.store,
          afterRedo.live,
          afterRedo.store,
        ]) {
          matrixExpect
            .soft(item.order)
            .toEqual(expect.arrayContaining(["A", "B", "host", "insert"]));
        }
        matrixExpect.soft(atInsert.live).toEqual(atInsert.store);
        matrixExpect.soft(afterRedo).toEqual(atInsert);
      } else {
        matrixExpect
          .soft(atInsert)
          .toEqual({ live: inserted, store: inserted });
        matrixExpect
          .soft(afterRedo)
          .toEqual({ live: inserted, store: inserted });
      }
      matrixExpect.soft(afterUndo).toEqual({ live: baseline, store: baseline });
    },
  );
});

describe("concurrent insertion edits", () => {
  const labelText = "Label ready to submit";
  const addShape = (x: number) =>
    UI.createElement("diamond", {
      x,
      y: 150,
      width: 25,
      height: 25,
    });
  const observeBoth = <T,>(
    get: (elements: readonly ExcalidrawElement[]) => T,
  ) => ({
    scene: get(h.app.scene.getElementsIncludingDeleted()),
    store: get(
      matrixOrderByFractionalIndex([...h.store.snapshot.elements.values()]),
    ),
  });
  const expectBoth = <T,>(both: { scene: T; store: T }, value: T) =>
    expect(both).toEqual({ scene: value, store: value });
  const triggerDuringSubmit = (
    elements: readonly ExcalidrawElement[],
    editing: unknown,
    labelId: string,
  ) =>
    labelId &&
    !editing &&
    elements.some((el) => el.id === labelId && !el.isDeleted) &&
    !elements.some((el) => el.type === "ellipse" && !el.isDeleted);
  const swap = <T extends ExcalidrawElement>(
    elements: readonly T[],
    a: string,
    b: string,
  ) => {
    const out = [...elements];
    const i = out.findIndex(({ id }) => id === a);
    const j = out.findIndex(({ id }) => id === b);
    if (i < 0 || j < 0) {
      throw new Error("Expected reorder pair");
    }
    [out[i], out[j]] = [out[j], out[i]];
    return out;
  };

  it.each([
    { entry: "drop", bound: false, destination: "C" },
    { entry: "drop", bound: true, destination: "C" },
    { entry: "drop", bound: true, destination: "C", inverted: true },
    { entry: "drop", bound: true, destination: "detached" },
    { entry: "drop", bound: true, destination: "deleted anchor" },
    { entry: "drop", bound: true, destination: "soft-deleted target" },
    { entry: "drop", bound: true, destination: "hard-deleted target" },
    { entry: "paste", bound: true, destination: "C" },
    { entry: "library", bound: true, destination: "C" },
  ])(
    "keeps insertion order and final text bindings ($entry, bound=$bound, host=$destination, inverted=$inverted)",
    async ({ entry, bound, destination, inverted }) => {
      const removedTarget = destination.endsWith("deleted target");
      let a = "";
      let b = "";
      let c = "";
      let existingText = "";
      let draftId = "";
      let insertedShape = "";
      let insertedPeer = "";
      let hostApplied = false;
      const onIncrement = vi.fn<(increment: StoreIncrement) => void>();
      const bind = (
        elements: readonly ExcalidrawElement[],
        target: string | null,
      ) =>
        elements.map((el) => {
          if (el.type === "text" && el.id === existingText) {
            return newElementWith(el, { containerId: target });
          }
          if (el.id === target) {
            return newElementWith(el, {
              boundElements: [
                ...(el.boundElements ?? []),
                { id: existingText, type: "text" },
              ],
            });
          }
          if (el.id === a) {
            return newElementWith(el, {
              boundElements: el.boundElements?.filter(
                ({ id }) => id !== existingText,
              ),
            });
          }
          return el;
        });

      const approve = vi.fn((elements: readonly ExcalidrawElement[]) => {
        const planned = bind(elements, b);
        const shape = planned.find((el) => el.type === "ellipse")!;
        const peer = planned.at(-1)!;
        insertedShape = shape.id;
        insertedPeer = peer.id;
        return planned.flatMap((el) => {
          if (el === shape || el === peer) {
            return [];
          }
          return el.id === b
            ? [inverted ? peer : shape, el]
            : el.id === c
            ? [inverted ? shape : peer, el]
            : [el];
        });
      });
      await render(
        <Excalidraw
          handleKeyboardGlobally
          onDuplicate={approve}
          onIncrement={onIncrement}
          onChange={(elements, state) => {
            if (
              hostApplied ||
              !triggerDuringSubmit(elements, state.editingTextElement, draftId)
            ) {
              return;
            }
            hostApplied = true;
            const updated = removedTarget
              ? elements
              : bind(elements, destination === "C" ? c : null);
            const reordered = swap(
              updated.map((el) => ({ ...el })),
              b,
              c,
            )
              .filter(
                (el) => destination !== "hard-deleted target" || el.id !== b,
              )
              .map((el) =>
                (destination === "soft-deleted target" && el.id === b) ||
                (destination === "deleted anchor" && el.id === c)
                  ? newElementWith(el, { isDeleted: true })
                  : el,
              );
            h.app.api.updateScene({
              elements: matrixSyncMovedIndices(
                reordered,
                new Map(
                  reordered
                    .filter((el) => el.id === b || el.id === c)
                    .map((el) => [el.id, el]),
                ),
              ),
              captureUpdate: CaptureUpdateAction.NEVER,
            });
          }}
        />,
      );
      a = addShape(480).id;
      b = addShape(530).id;
      c = addShape(580).id;
      const text = API.createElement({
        type: "text",
        text: "Previously committed",
        containerId: a,
      });
      existingText = text.id;
      act(() =>
        h.app.api.updateScene({
          elements: bind(
            [...h.app.scene.getElementsIncludingDeleted(), text],
            a,
          ),
          captureUpdate: CaptureUpdateAction.NEVER,
        }),
      );

      const { editor } = await openEmptyLabel(10);
      draftId = h.state.editingTextElement!.id;
      updateTextEditor(editor, labelText);
      const shape = API.createElement({
        type: "ellipse",
        width: 100,
        height: 100,
      });
      const peer = bound
        ? API.createElement({
            type: "text",
            text: "Inserted label",
            containerId: shape.id,
          })
        : API.createElement({ type: "rectangle", x: 130 });
      const elements = [
        bound
          ? {
              ...shape,
              boundElements: [{ id: peer.id, type: "text" as const }],
            }
          : shape,
        peer,
      ];
      const file = new h.app.ownerWindow.File(
        [serializeAsJSON(elements, h.state, {}, "local")],
        "scene.excalidraw",
        { type: MIME_TYPES.json },
      );
      const inspect = (all: readonly ExcalidrawElement[]) => {
        const live = all.filter((el) => !el.isDeleted);
        const label = live.find(({ id }) => id === existingText);
        const container = live.find(({ id }) => id === insertedShape);
        const addition = live.find(({ id }) => id === insertedPeer);
        return {
          order: live
            .map(({ id }) => id)
            .filter((id) =>
              [a, b, c, insertedShape, insertedPeer].includes(id),
            ),
          parent: label?.type === "text" ? label.containerId : undefined,
          owners: live.flatMap((el) =>
            (el.boundElements ?? [])
              .filter(({ id, type }) => id === existingText && type === "text")
              .map(() => el.id),
          ),
          layerValid:
            container && addition ? container.index! < addition.index! : true,
          insertedBindingValid:
            !bound ||
            !container ||
            (addition?.type === "text" &&
              addition.containerId === container.id &&
              container.boundElements?.filter(
                ({ id, type }) => id === addition.id && type === "text",
              ).length === 1),
        };
      };
      const depth = h.history.undoStack.length;
      const baseline = h.store.snapshot.elements;
      onIncrement.mockClear();
      const observe = () => ({
        result: observeBoth(inspect),
        editing: h.state.editingTextElement,
        depth: h.history.undoStack.length,
        selected: !!h.state.selectedElementIds[insertedShape],
        increments: onIncrement.mock.calls.map(([increment]) => increment),
      });
      let observed: ReturnType<typeof observe>;
      if (entry === "drop") {
        observed = await dropSceneAndUndoAtFirstUpdate(
          file,
          "ellipse",
          observe,
          true,
        );
      } else {
        if (entry === "library") {
          await API.drop([
            {
              kind: "string",
              type: MIME_TYPES.excalidrawlib,
              value: serializeLibraryAsJSON([
                {
                  id: "bound-shape-item",
                  status: "unpublished",
                  created: 0,
                  elements,
                },
              ]),
            },
          ]);
        } else {
          const doc = h.app.ownerDocument;
          const canvas = GlobalTestState.interactiveCanvas;
          // Route the paste to the canvas without blurring the draft before
          // the clipboard insertion has a chance to submit it.
          const focus = vi
            .spyOn(doc, "activeElement", "get")
            .mockReturnValue(canvas);
          const hitTest = Object.getOwnPropertyDescriptor(
            doc,
            "elementFromPoint",
          );
          Object.defineProperty(doc, "elementFromPoint", {
            configurable: true,
            value: () => canvas,
          });
          try {
            await act(() =>
              h.app.clipboard.pasteFromClipboard(
                createPasteEvent({
                  types: {
                    "text/plain": serializeAsClipboardJSON({
                      elements,
                      files: null,
                    }),
                  },
                }),
              ),
            );
          } finally {
            focus.mockRestore();
            if (hitTest) {
              Object.defineProperty(doc, "elementFromPoint", hitTest);
            } else {
              Reflect.deleteProperty(doc, "elementFromPoint");
            }
          }
        }
        await waitFor(() =>
          expect(h.app.scene.getNonDeletedElement(insertedShape)).toBeTruthy(),
        );
        observed = observe();
        Keyboard.undo();
      }
      const undone = observeBoth(inspect);
      Keyboard.redo();
      const redone = observeBoth(inspect);

      expect(approve).toHaveBeenCalledTimes(1);
      expect(hostApplied).toBe(true);
      expect(observed.editing).toBeNull();
      expect(observed.depth).toBe(depth + 2);
      expect(observed.selected).toBe(true);
      const host = {
        order:
          destination === "deleted anchor"
            ? [a, b]
            : removedTarget
            ? [a, c]
            : [a, c, b],
        parent: destination === "C" ? c : removedTarget ? a : null,
        owners: destination === "C" ? [c] : removedTarget ? [a] : [],
        layerValid: true,
        insertedBindingValid: true,
      };
      expectBoth(undone, host);
      const expected = {
        ...host,
        parent: removedTarget ? null : host.parent,
        owners: removedTarget ? [] : host.owners,
        order:
          destination === "deleted anchor"
            ? [a, insertedShape, b, insertedPeer]
            : removedTarget
            ? [a, insertedShape, insertedPeer, c]
            : [a, c, insertedShape, insertedPeer, b],
      };
      expectBoth(observed.result, expected);
      expectBoth(redone, expected);
      const replay = new Map(baseline);
      const stages = observed.increments.map(({ change, type }) => {
        for (const element of Object.values(change.elements)) {
          replay.set(element.id, element);
        }
        const stage = inspect(
          matrixOrderByFractionalIndex([...replay.values()]),
        );
        expect(stage.owners).toEqual(stage.parent ? [stage.parent] : []);
        expect(stage.layerValid).toBe(true);
        expect(stage.insertedBindingValid).toBe(true);
        return { ...stage, type };
      });
      expect(stages).toContainEqual({ ...host, type: "ephemeral" });
      expect(stages.at(-1)).toEqual({ ...expected, type: "durable" });
      Keyboard.undo();
      Keyboard.undo();
      expect(h.app.scene.getNonDeletedElement(draftId)).toBeNull();
      expectBoth(observeBoth(inspect), host);
    },
  );

  it.each(["independent", "cyclic", "deleted anchor"] as const)(
    "preserves placement when onDuplicate and the later callback produce %s changes",
    async (reorder) => {
      let a = "";
      let b = "";
      let c = "";
      let d = "";
      let e = "";
      let labelId = "";
      let hostApplied = false;
      const ids = (elements: readonly ExcalidrawElement[]) =>
        elements.flatMap(({ id, type, isDeleted }) =>
          isDeleted
            ? []
            : type === "ellipse"
            ? ["insert"]
            : id === a
            ? ["A"]
            : id === b
            ? ["B"]
            : id === c
            ? ["C"]
            : id === d
            ? ["D"]
            : id === e
            ? ["E"]
            : [],
        );
      await render(
        <Excalidraw
          handleKeyboardGlobally
          onDuplicate={(elements) => {
            const insertion = elements.find(({ type }) => type === "ellipse")!;
            const existing = elements.filter(({ id }) => id !== insertion.id);
            if (reorder === "deleted anchor") {
              existing.splice(
                existing.findIndex(({ id }) => id === b),
                0,
                insertion,
              );
              return existing;
            }
            const reordered = swap(existing, a, b);
            return [
              insertion,
              ...(reorder === "cyclic" ? swap(reordered, d, e) : reordered),
            ];
          }}
          onChange={(elements, state) => {
            if (
              hostApplied ||
              !triggerDuringSubmit(elements, state.editingTextElement, labelId)
            ) {
              return;
            }
            hostApplied = true;
            if (reorder === "deleted anchor") {
              h.app.api.updateScene({
                elements: elements.filter(({ id }) => id !== b),
                captureUpdate: CaptureUpdateAction.NEVER,
              });
              return;
            }
            const hostPair = reorder === "cyclic" ? [b, c] : [c, d];
            const reordered = swap(
              elements.map((el) => ({ ...el })),
              hostPair[0],
              hostPair[1],
            );
            const moved = new Map(
              reordered
                .filter(({ id }) => hostPair.includes(id))
                .map((el) => [el.id, el]),
            );
            h.app.api.updateScene({
              elements: matrixSyncMovedIndices(reordered, moved),
              captureUpdate: CaptureUpdateAction.NEVER,
            });
          }}
        />,
      );
      a = addShape(480).id;
      b = addShape(530).id;
      c = addShape(580).id;
      d = addShape(630).id;
      e = addShape(680).id;
      const { editor } = await openEmptyLabel(10);
      labelId = h.state.editingTextElement!.id;
      updateTextEditor(editor, labelText);
      const inserted = await dropSceneAndUndoAtFirstUpdate(
        ellipseSceneFile(),
        "ellipse",
        () => observeBoth(ids),
        true,
      );
      const undone = observeBoth(ids);
      Keyboard.redo();
      const redone = observeBoth(ids);
      expect(hostApplied).toBe(true);
      expectBoth(
        undone,
        reorder === "cyclic"
          ? ["A", "C", "B", "D", "E"]
          : reorder === "deleted anchor"
          ? ["A", "C", "D", "E"]
          : ["A", "B", "D", "C", "E"],
      );
      const expected =
        reorder === "cyclic"
          ? ["insert", "A", "C", "B", "E", "D"]
          : reorder === "deleted anchor"
          ? ["A", "insert", "C", "D", "E"]
          : ["insert", "B", "A", "D", "C", "E"];
      expectBoth(inserted, expected);
      expectBoth(redone, expected);
    },
  );

  it.each(["conflict", "separate ends", "other end already bound"] as const)(
    "keeps reverse references consistent with the final endpoints (%s)",
    async (bindings) => {
      let a = "";
      let b = "";
      let c = "";
      let d = "";
      let arrow = "";
      let labelId = "";
      let hostApplied = false;
      const combined = bindings === "separate ends";
      const onIncrement = vi.fn<(increment: StoreIncrement) => void>();
      const metadata = { ownerId: 15n };
      const bind = (
        elements: readonly ExcalidrawElement[],
        target: string,
        endpoint: "startBinding" | "endBinding" = "endBinding",
      ) =>
        elements.map((el) => {
          if (el.id === target) {
            return newElementWith(el, {
              boundElements: [
                ...(el.boundElements ?? []),
                { type: "arrow", id: arrow },
              ],
            });
          }
          if (el.id === arrow && el.type === "arrow") {
            return newElementWith(el, {
              [endpoint]: {
                elementId: target,
                mode: "inside",
                fixedPoint: [0.5, 0.5],
              },
            });
          }
          return el;
        });
      const inspect = (elements: readonly ExcalidrawElement[]) => {
        const link = elements.find((el) => el.id === arrow);
        return {
          ...(combined
            ? {
                layers: elements
                  .filter((el) => !el.isDeleted && [a, b, c, d].includes(el.id))
                  .map((el) => el.id),
                metadata: elements.find((el) => el.id === c)?.customData,
                inserted: elements.some(
                  (el) => !el.isDeleted && el.type === "ellipse",
                ),
              }
            : {}),
          start:
            link?.type === "arrow" ? link.startBinding?.elementId : undefined,
          end: link?.type === "arrow" ? link.endBinding?.elementId : undefined,
          a:
            elements
              .find((el) => el.id === a)
              ?.boundElements?.filter(({ id }) => id === arrow).length ?? 0,
          b:
            elements
              .find((el) => el.id === b)
              ?.boundElements?.filter(({ id }) => id === arrow).length ?? 0,
        };
      };
      await render(
        <Excalidraw
          handleKeyboardGlobally
          onIncrement={combined ? onIncrement : undefined}
          onDuplicate={(elements) => {
            const next = bind(
              elements,
              a,
              combined ? "startBinding" : "endBinding",
            );
            return combined
              ? swap(next, a, b).map((el) =>
                  el.id === c ? { ...el, customData: undefined } : el,
                )
              : next;
          }}
          onChange={(elements, state) => {
            if (
              hostApplied ||
              !triggerDuringSubmit(elements, state.editingTextElement, labelId)
            ) {
              return;
            }
            hostApplied = true;
            const next = bind(elements, b);
            const reordered = combined
              ? swap(
                  next.map((el) => ({ ...el })),
                  c,
                  d,
                )
              : next;
            h.app.api.updateScene({
              elements: combined
                ? matrixSyncMovedIndices(
                    reordered,
                    new Map(
                      reordered
                        .filter((el) => el.id === c || el.id === d)
                        .map((el) => [el.id, el]),
                    ),
                  )
                : reordered,
              captureUpdate: CaptureUpdateAction.NEVER,
            });
          }}
        />,
      );
      a = addShape(480).id;
      b = addShape(530).id;
      if (combined) {
        c = addShape(580).id;
        d = addShape(630).id;
      }
      const unbound = API.createElement({ type: "arrow", x: 480, y: 210 });
      arrow = unbound.id;
      act(() =>
        h.app.api.updateScene({
          elements:
            bindings === "other end already bound"
              ? bind(
                  [...h.app.scene.getElementsIncludingDeleted(), unbound],
                  a,
                  "startBinding",
                )
              : [...h.app.scene.getElementsIncludingDeleted(), unbound],
          captureUpdate: CaptureUpdateAction.NEVER,
        }),
      );
      if (combined) {
        act(() =>
          h.app.api.updateScene({
            elements: h.app.scene
              .getElementsIncludingDeleted()
              .map((el) =>
                el.id === c ? newElementWith(el, { customData: metadata }) : el,
              ),
            captureUpdate: CaptureUpdateAction.NEVER,
          }),
        );
      }
      const { editor } = await openEmptyLabel(10);
      labelId = h.state.editingTextElement!.id;
      updateTextEditor(editor, labelText);
      const depth = h.history.undoStack.length;
      const baseline = h.store.snapshot.elements;
      onIncrement.mockClear();
      const observed = await dropSceneAndUndoAtFirstUpdate(
        ellipseSceneFile(),
        "ellipse",
        (element) => ({
          inserted: observeBoth(inspect),
          editing: h.state.editingTextElement,
          selected: h.state.selectedElementIds[element.id],
          undoDepth: h.history.undoStack.length,
          increments: onIncrement.mock.calls.map(([increment]) => increment),
        }),
        true,
      );
      const undone = observeBoth(inspect);
      Keyboard.redo();
      const redone = observeBoth(inspect);
      expect(hostApplied).toBe(true);
      expect(observed.editing).toBeNull();
      expect(observed.selected).toBe(true);
      expect(observed.undoDepth).toBe(depth + 2);
      const expected = {
        ...(combined
          ? { layers: [b, a, d, c], metadata: undefined, inserted: true }
          : {}),
        start: bindings === "conflict" ? undefined : a,
        end: b,
        a: bindings === "conflict" ? 0 : 1,
        b: 1,
      };
      expectBoth(
        undone,
        combined
          ? {
              ...expected,
              start: undefined,
              a: 0,
              layers: [a, b, d, c],
              metadata,
              inserted: false,
            }
          : expected,
      );
      expectBoth(observed.inserted, expected);
      expectBoth(redone, expected);
      if (combined) {
        const replay = new Map(baseline);
        const stages = observed.increments.map(({ change, type }) => {
          for (const element of Object.values(change.elements)) {
            replay.set(element.id, element);
          }
          const elements = matrixOrderByFractionalIndex([...replay.values()]);
          for (const el of elements) {
            if (!el.isDeleted) {
              for (const ref of el.boundElements ?? []) {
                const bound = replay.get(ref.id);
                expect(bound?.isDeleted).toBe(false);
                if (bound?.type === "arrow") {
                  expect([
                    bound.startBinding?.elementId,
                    bound.endBinding?.elementId,
                  ]).toContain(el.id);
                }
              }
            }
          }
          return { ...inspect(elements), type };
        });
        expect(stages).toContainEqual({
          layers: [a, b, d, c],
          metadata,
          inserted: false,
          start: undefined,
          end: b,
          a: 0,
          b: 1,
          type: "ephemeral",
        });
        expect(stages.at(-1)).toEqual({ ...expected, type: "durable" });
      }
    },
  );

  it.each([false, true])(
    "clears approved metadata unless the host updates it during submission (%s)",
    async (hostUpdatesMetadata) => {
      let target = "";
      let labelId = "";
      let hostApplied = false;
      const original = { owner: "original" };
      const replacement = { owner: "updated during submission" };
      const read = (elements: readonly ExcalidrawElement[]) =>
        elements.find(({ id }) => id === target)?.customData;
      await render(
        <Excalidraw
          handleKeyboardGlobally
          onChange={(elements, state) => {
            if (
              !hostUpdatesMetadata ||
              hostApplied ||
              !triggerDuringSubmit(elements, state.editingTextElement, labelId)
            ) {
              return;
            }
            hostApplied = true;
            h.app.api.updateScene({
              elements: elements.map((el) =>
                el.id === target
                  ? newElementWith(el, { customData: replacement })
                  : el,
              ),
              captureUpdate: CaptureUpdateAction.NEVER,
            });
          }}
          onDuplicate={(elements) =>
            elements.map((el) =>
              el.id === target ? { ...el, customData: undefined } : el,
            )
          }
        />,
      );
      target = addShape(500).id;
      act(() =>
        h.app.api.updateScene({
          elements: h.app.scene
            .getElementsIncludingDeleted()
            .map((el) =>
              el.id === target
                ? newElementWith(el, { customData: original })
                : el,
            ),
          captureUpdate: CaptureUpdateAction.NEVER,
        }),
      );
      const { editor } = await openEmptyLabel(10);
      labelId = h.state.editingTextElement!.id;
      updateTextEditor(editor, labelText);
      expectBoth(observeBoth(read), original);
      const inserted = await dropSceneAndUndoAtFirstUpdate(
        ellipseSceneFile(),
        "ellipse",
        () => observeBoth(read),
        true,
      );
      const undone = observeBoth(read);
      Keyboard.redo();
      const redone = observeBoth(read);
      expect(hostApplied).toBe(hostUpdatesMetadata);
      expectBoth(undone, hostUpdatesMetadata ? replacement : original);
      expectBoth(inserted, hostUpdatesMetadata ? replacement : undefined);
      expectBoth(redone, hostUpdatesMetadata ? replacement : undefined);
    },
  );

  it.each([
    {
      name: "approved revival",
      deleted: true,
      approved: { isDeleted: false },
      inserted: [false, 100],
    },
    {
      name: "later soft deletion",
      approved: { opacity: 60 },
      host: { isDeleted: true },
      inserted: [true, 100],
    },
    {
      name: "later field edit",
      approved: { isDeleted: true },
      host: { opacity: 80 },
      inserted: [false, 80],
    },
    {
      name: "approved soft deletion",
      approved: { isDeleted: true },
      inserted: [true, 100],
    },
    {
      name: "approved soft deletion after a host version echo",
      approved: { isDeleted: true },
      host: { opacity: 100 },
      inserted: [true, 100],
    },
    {
      name: "approval omitted before later field edit",
      host: { opacity: 80 },
      inserted: [false, 80],
    },
    {
      name: "later hard removal of a tombstone",
      deleted: true,
      approved: { isDeleted: false },
      remove: true,
      inserted: [undefined, 100],
    },
    {
      name: "later revival and field edit",
      deleted: true,
      approved: { isDeleted: false, opacity: 60 },
      host: { isDeleted: false, opacity: 80 },
      inserted: [false, 80],
    },
  ])(
    "merges element lifetime ($name)",
    async ({ deleted = false, approved, host, remove, inserted }) => {
      const existing = newElementWith<ExcalidrawElement>(
        API.createElement({ type: "diamond", x: 500, y: 150 }),
        { isDeleted: deleted },
      );
      let draftId = "";
      let hostApplied = false;
      await render(
        <Excalidraw
          handleKeyboardGlobally
          onDuplicate={(elements) =>
            approved
              ? elements.map((el) =>
                  el.id === existing.id ? newElementWith(el, approved) : el,
                )
              : elements.filter(({ id }) => id !== existing.id)
          }
          onChange={(elements, state) => {
            if (
              (!host && !remove) ||
              hostApplied ||
              !triggerDuringSubmit(elements, state.editingTextElement, draftId)
            ) {
              return;
            }
            hostApplied = true;
            const latest = h.app.scene.getElementsIncludingDeleted();
            h.app.api.updateScene({
              elements: remove
                ? latest.filter(({ id }) => id !== existing.id)
                : latest.map((el) =>
                    el.id === existing.id
                      ? newElementWith(el, host!, true)
                      : el,
                  ),
              captureUpdate: CaptureUpdateAction.NEVER,
            });
          }}
        />,
      );
      act(() =>
        h.app.api.updateScene({
          elements: [existing],
          captureUpdate: CaptureUpdateAction.NEVER,
        }),
      );
      const { editor } = await openEmptyLabel(10);
      draftId = h.state.editingTextElement!.id;
      updateTextEditor(editor, labelText);
      const inspect = (elements: readonly ExcalidrawElement[]) => {
        const element = elements.find(({ id }) => id === existing.id);
        return element && [element.isDeleted, element.opacity];
      };
      const depth = h.history.undoStack.length;
      const first = await dropSceneAndUndoAtFirstUpdate(
        ellipseSceneFile(),
        "ellipse",
        ({ id }) => ({
          result: observeBoth(inspect),
          editing: h.state.editingTextElement,
          depth: h.history.undoStack.length,
          selected: h.state.selectedElementIds[id],
        }),
        true,
      );
      const undone = observeBoth(inspect);
      Keyboard.redo();
      const redone = observeBoth(inspect);
      const before = [host?.isDeleted ?? deleted, host?.opacity ?? 100];
      expect(hostApplied).toBe(Boolean(host || remove));
      expect(first).toMatchObject({
        editing: null,
        depth: depth + 2,
        selected: true,
      });
      if (remove) {
        // The Store keeps a tombstone even when the host removes the element.
        expect(undone).toEqual({ scene: undefined, store: [true, 100] });
        expect(first.result).toEqual(undone);
        expect(redone).toEqual(undone);
      } else {
        expectBoth(undone, before);
        expectBoth(first.result, inserted);
        expectBoth(redone, inserted);
      }
    },
  );

  it.each([
    "competing label",
    "competing label after approved omission",
    "competing label after approved soft deletion",
    "cleared slot",
    "unchanged slot",
  ] as const)(
    "honors the container text slot during insertion (%s)",
    async (scenario) => {
      let target = "";
      let neighbor = "";
      let draftId = "";
      let hostApplied = false;
      const original = API.createElement({
        type: "text",
        text: "Existing or later label",
        x: 540,
        y: 260,
      });
      const approved = newElementWith(
        API.createElement({
          type: "text",
          text: "Approved label",
          x: 630,
          y: 260,
        }),
        { customData: { owner: "approval" } },
      );
      const setOwner = (
        elements: readonly ExcalidrawElement[],
        owner: string | null,
      ) =>
        elements.map((el) => {
          if (el.id === target) {
            const arrows = (el.boundElements ?? []).filter(
              ({ type }) => type === "arrow",
            );
            return newElementWith(el, {
              boundElements: owner
                ? [...arrows, { id: owner, type: "text" }]
                : arrows,
            });
          }
          if (
            el.type === "text" &&
            [original.id, approved.id].includes(el.id)
          ) {
            return newElementWith(el, {
              containerId: el.id === owner ? target : null,
            });
          }
          return el;
        });
      const initialOwner = scenario.startsWith("competing label")
        ? null
        : original.id;
      const hostOwner = scenario === "cleared slot" ? null : original.id;
      const onIncrement = vi.fn<(increment: StoreIncrement) => void>();
      await render(
        <Excalidraw
          handleKeyboardGlobally
          onIncrement={onIncrement}
          onDuplicate={(elements) => {
            const planned = setOwner(elements, approved.id);
            if (scenario === "competing label after approved omission") {
              return planned.filter(({ id }) => id !== original.id);
            }
            if (scenario === "competing label after approved soft deletion") {
              return planned.map((el) =>
                el.id === original.id
                  ? newElementWith(el, { isDeleted: true })
                  : el,
              );
            }
            return planned;
          }}
          onChange={(elements, state) => {
            if (
              hostApplied ||
              !triggerDuringSubmit(elements, state.editingTextElement, draftId)
            ) {
              return;
            }
            hostApplied = true;
            const reordered = swap(
              setOwner(elements, hostOwner).map((el) => ({ ...el })),
              target,
              neighbor,
            );
            h.app.api.updateScene({
              elements: matrixSyncMovedIndices(
                reordered,
                new Map(
                  reordered
                    .filter(({ id }) => id === target || id === neighbor)
                    .map((el) => [el.id, el]),
                ),
              ),
              captureUpdate: CaptureUpdateAction.NEVER,
            });
          }}
        />,
      );
      target = addShape(550).id;
      neighbor = addShape(650).id;
      const arrow = API.createElement({
        type: "arrow",
        endBinding: {
          elementId: target,
          mode: "inside",
          fixedPoint: [0.5, 0.5],
        },
      });
      act(() =>
        h.app.api.updateScene({
          elements: setOwner(
            [
              ...h.app.scene.getElementsIncludingDeleted().map((el) =>
                el.id === target
                  ? newElementWith(el, {
                      boundElements: [{ id: arrow.id, type: "arrow" }],
                    })
                  : el,
              ),
              original,
              approved,
              arrow,
            ],
            initialOwner,
          ),
          captureUpdate: CaptureUpdateAction.NEVER,
        }),
      );
      const { editor } = await openEmptyLabel(10);
      draftId = h.state.editingTextElement!.id;
      updateTextEditor(editor, labelText);
      const inspect = (elements: readonly ExcalidrawElement[]) => {
        const live = elements.filter(({ isDeleted }) => !isDeleted);
        const connector = live.find(({ id }) => id === arrow.id);
        return {
          order: live
            .filter(({ id }) => id === target || id === neighbor)
            .map(({ id }) => id),
          end:
            connector?.type === "arrow"
              ? connector.endBinding?.elementId
              : null,
          owners: [original.id, approved.id].map((id) => {
            const label = live.find((el) => el.id === id);
            return label?.type === "text"
              ? [label.containerId, label.originalText, label.customData]
              : undefined;
          }),
          refs: live.find(({ id }) => id === target)?.boundElements ?? [],
        };
      };
      const expected = (owner: string | null): ReturnType<typeof inspect> => ({
        order: [neighbor, target],
        end: target,
        owners: [
          [
            owner === original.id ? target : null,
            original.originalText,
            undefined,
          ],
          [
            owner === approved.id ? target : null,
            approved.originalText,
            approved.customData,
          ],
        ],
        refs: [
          { id: arrow.id, type: "arrow" },
          ...(owner ? [{ id: owner, type: "text" as const }] : []),
        ],
      });
      const baseline = h.store.snapshot.elements;
      const depth = h.history.undoStack.length;
      onIncrement.mockClear();
      const inserted = await dropSceneAndUndoAtFirstUpdate(
        ellipseSceneFile(),
        "ellipse",
        ({ id }) => ({
          result: observeBoth(inspect),
          depth: h.history.undoStack.length,
          editing: h.state.editingTextElement,
          selected: h.state.selectedElementIds[id],
          increments: onIncrement.mock.calls.map(([increment]) => increment),
        }),
        true,
      );
      const undone = observeBoth(inspect);
      Keyboard.redo();
      const redone = observeBoth(inspect);
      expect(hostApplied).toBe(true);
      expect(inserted).toMatchObject({
        depth: depth + 2,
        editing: null,
        selected: true,
      });
      const host = expected(hostOwner);
      expectBoth(undone, host);
      const finalOwner = initialOwner === hostOwner ? approved.id : hostOwner;
      const final = expected(finalOwner);
      expectBoth(inserted.result, final);
      expectBoth(redone, final);

      const replay = new Map(baseline);
      const stages = inserted.increments.map(({ change, type }) => {
        for (const element of Object.values(change.elements)) {
          replay.set(element.id, element);
        }
        const stage = inspect(
          matrixOrderByFractionalIndex([...replay.values()]),
        );
        expect(stage.refs.filter(({ type }) => type === "text")).toEqual(
          [original, approved].flatMap(({ id }, index) =>
            stage.owners[index]?.[0] === target ? [{ id, type: "text" }] : [],
          ),
        );
        return { ...stage, type };
      });
      expect(stages.slice(0, -1)).toContainEqual({
        ...host,
        type: "ephemeral",
      });
      expect(stages.at(-1)).toEqual({ ...final, type: "durable" });
    },
  );
});
