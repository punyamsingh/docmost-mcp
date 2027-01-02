import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import * as Y from 'yjs';
import type { EditorNode } from './docmost.js';

export class LiveUnavailableError extends Error {}
export class LiveRefusedError extends Error {}
export class LiveUnconfirmedError extends Error {}

export type YjsSelection = { anchor: unknown; head: unknown };

export type LiveDocument = {
  document: EditorNode;
  replace: (block: EditorNode, start: number, end: number, newText: string) => void;
  insertBlocks: (after: EditorNode | undefined, nodes: EditorNode[]) => void;
  insertChildren: (parent: EditorNode, index: number, nodes: EditorNode[]) => void;
  deleteBlocks: (nodes: EditorNode[]) => void;
  selection: (block: EditorNode, start: number, end: number) => YjsSelection;
  waitFor: (test: (document: EditorNode) => boolean, timeoutMs: number) => Promise<boolean>;
  updateMarks: (
    type: string,
    matches: (attrs: Record<string, unknown>) => boolean,
    next: (attrs: Record<string, unknown>) => Record<string, unknown> | null,
  ) => number;
  canEdit: boolean;
  transact: (change: () => void) => void;
  confirm: (timeoutMs: number) => Promise<void>;
  close: () => void;
};

// How many elements may sit inside one another in a live document. Reading one, and walking what was read, takes a
// call for each level, so a member who nests thousands of elements would overflow the stack. The limit is twice the
// deepest page Markdown written through this server makes: a list in a list 100 times, which is 201 elements.
export const MAX_LIVE_NESTING = 400;

const tooDeep = () =>
  new LiveRefusedError(
    `This page's live document is nested more than ${MAX_LIVE_NESTING} elements deep, which is too deep to edit here.`,
  );

// An editor names a mark that may overlap itself, such as a comment, `type--hash`. A search and a slice read a name
// of any length in one pass.
const markName = (attributeName: string): string => {
  const cut = attributeName.indexOf('--');
  return cut === -1 ? attributeName : attributeName.slice(0, cut);
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

type DeltaOperation = { insert: unknown; attributes?: Record<string, unknown> };

const isDeltaOperation = (value: unknown): value is DeltaOperation =>
  isRecord(value) && 'insert' in value && (value.attributes === undefined || isRecord(value.attributes));

const deltaOf = (text: Y.XmlText): DeltaOperation[] => {
  const delta: unknown = text.toDelta();
  return Array.isArray(delta) ? delta.filter(isDeltaOperation) : [];
};

const textNodes = (text: Y.XmlText): EditorNode[] =>
  deltaOf(text).flatMap((operation) => {
    if (typeof operation.insert !== 'string') {
      return [];
    }
    const marks = Object.entries(operation.attributes ?? {}).map(([name, attrs]) =>
      isRecord(attrs) && Object.keys(attrs).length > 0 ? { type: markName(name), attrs } : { type: markName(name) },
    );
    return [{ type: 'text', text: operation.insert, ...(marks.length > 0 ? { marks } : {}) }];
  });

const toEditorNode = (element: Y.XmlElement, blocks: Map<EditorNode, Y.XmlElement>, depth: number): EditorNode => {
  if (depth > MAX_LIVE_NESTING) {
    throw tooDeep();
  }
  const attrs = element.getAttributes();
  const content = element
    .toArray()
    .flatMap((child) =>
      child instanceof Y.XmlText
        ? textNodes(child)
        : child instanceof Y.XmlElement
          ? [toEditorNode(child, blocks, depth + 1)]
          : [],
    );
  const node: EditorNode = {
    type: element.nodeName,
    ...(Object.keys(attrs).length > 0 ? { attrs } : {}),
    ...(content.length > 0 ? { content } : {}),
  };
  blocks.set(node, element);
  return node;
};

const lengthOf = (operation: DeltaOperation) => (typeof operation.insert === 'string' ? operation.insert.length : 1);

type TextRun = { text: Y.XmlText; offset: number; length: number };

// The texts of a block and where each starts in it; a child that is not text takes one position.
const textRuns = (element: Y.XmlElement): TextRun[] => {
  const runs: TextRun[] = [];
  let offset = 0;
  for (const child of element.toArray()) {
    const length = child instanceof Y.XmlText ? child.length : 1;
    if (child instanceof Y.XmlText) {
      runs.push({ text: child, offset, length });
    }
    offset += length;
  }
  return runs;
};

// The parts of `runs` between `start` and `end`. The first is found by halving, so a block of many texts is not
// read from its start for every range asked of it.
const textPieces = (runs: TextRun[], start: number, end: number) => {
  let low = 0;
  let high = runs.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    const run = runs[middle];
    if (run !== undefined && run.offset + run.length > start) {
      high = middle;
    } else {
      low = middle + 1;
    }
  }
  const pieces: { text: Y.XmlText; from: number; to: number }[] = [];
  for (let index = low; index < runs.length; index += 1) {
    const run = runs[index];
    if (run === undefined || run.offset >= end) {
      break;
    }
    pieces.push({
      text: run.text,
      from: Math.max(start, run.offset) - run.offset,
      to: Math.min(end, run.offset + run.length) - run.offset,
    });
  }
  return pieces;
};

// Every text of the document, in reading order. It keeps its own list of what is left to visit, so a document that
// was nested deeper after it was opened costs no stack.
const allTexts = (fragment: Y.XmlFragment): Y.XmlText[] => {
  const texts: Y.XmlText[] = [];
  const pending: unknown[] = [fragment];
  while (pending.length > 0) {
    const node = pending.pop();
    if (node instanceof Y.XmlText) {
      texts.push(node);
    } else if (node instanceof Y.XmlFragment) {
      const children = node.toArray();
      for (let index = children.length - 1; index >= 0; index -= 1) {
        pending.push(children[index]);
      }
    }
  }
  return texts;
};

// Docmost validates all four fields, which Y.relativePositionToJSON omits when empty.
const positionOf = (text: Y.XmlText, index: number) => {
  const position = Y.createRelativePositionFromTypeIndex(text, index);
  return { type: position.type, tname: position.tname, item: position.item, assoc: position.assoc };
};

// How deep `element` sits in its document. A block of the document itself is at depth 1.
const depthOf = (element: Y.XmlElement): number => {
  let depth = 1;
  for (let parent = element.parent; parent instanceof Y.XmlElement; parent = parent.parent) {
    depth += 1;
  }
  return depth;
};

// Refuses nodes that would sit deeper than a live document may nest, before any of them is written.
const refuseDeepNodes = (nodes: EditorNode[], depth: number) => {
  for (const node of nodes) {
    if (node.type === 'text') {
      continue;
    }
    if (depth > MAX_LIVE_NESTING) {
      throw tooDeep();
    }
    refuseDeepNodes(node.content ?? [], depth + 1);
  }
};

// Its caller has run refuseDeepNodes on `nodes`, which bounds how deep these calls go.
const fillElement = (element: Y.XmlElement, nodes: EditorNode[]) => {
  let run: Y.XmlText | undefined;
  for (const node of nodes) {
    if (node.type === 'text') {
      if (run === undefined) {
        run = new Y.XmlText();
        element.insert(element.length, [run]);
      }
      const attributes = Object.fromEntries((node.marks ?? []).map((mark) => [mark.type, mark.attrs ?? {}]));
      run.insert(run.length, node.text ?? '', attributes);
      continue;
    }
    run = undefined;
    const child = new Y.XmlElement(node.type);
    element.insert(element.length, [child]);
    setAttributes(child, node.attrs ?? {});
    fillElement(child, node.content ?? []);
  }
};

const setAttributes = (element: Y.XmlElement, attrs: Record<string, unknown>) => {
  for (const [name, value] of Object.entries(attrs)) {
    if (value !== undefined) {
      Reflect.apply(element.setAttribute.bind(element), undefined, [name, value]);
    }
  }
};

const readDocument = (fragment: Y.XmlFragment, blocks: Map<EditorNode, Y.XmlElement>): EditorNode => ({
  type: 'doc',
  content: fragment
    .toArray()
    .flatMap((child) => (child instanceof Y.XmlElement ? [toEditorNode(child, blocks, 1)] : [])),
});

const createLiveDocument = (
  provider: HocuspocusProvider,
  ydoc: Y.Doc,
  destroy: () => void,
  canEdit: boolean,
): LiveDocument => {
  const blocks = new Map<EditorNode, Y.XmlElement>();
  const fragment = ydoc.getXmlFragment('default');
  const document = readDocument(fragment, blocks);

  const elementOf = (block: EditorNode) => {
    const element = blocks.get(block);
    if (element === undefined) {
      throw new LiveUnconfirmedError('The live document changed shape while editing; re-read the page.');
    }
    return element;
  };

  // Replacements wait here until the change they are part of ends, and each text is then rewritten in two passes.
  // Applied one at a time, each read its whole text again, so replacing a word thousands of times in a text cut into
  // thousands of pieces took many seconds. `lowest` is where the earliest waiting replacement of a block starts: a
  // replacement that ends at or before it is not moved by the ones waiting, so the positions it was given still hold.
  type Replacement = { from: number; to: number; insert: string };
  const waiting = new Map<Y.XmlText, Replacement[]>();
  const layouts = new Map<Y.XmlElement, { runs: TextRun[]; lowest: number }>();
  let changing = false;

  const applyReplacements = () => {
    const texts = [...waiting];
    waiting.clear();
    layouts.clear();
    for (const [text, replacements] of texts) {
      const operations = deltaOf(text);
      // The old text goes first and the new text second, each in one pass. Yjs tidies the marks around a deletion, and
      // new text put in after that joins the text beside it instead of standing apart with marks of its own.
      const deletions: ({ retain: number } | { delete: number })[] = [];
      const insertions: ({ retain: number } | { insert: string; attributes: Record<string, unknown> })[] = [];
      let kept = 0;
      let position = 0;
      let index = 0;
      for (const { from, to, insert } of replacements.sort((first, second) => first.from - second.from)) {
        if (from > kept) {
          deletions.push({ retain: from - kept });
          insertions.push({ retain: from - kept });
        }
        if (to > from) {
          deletions.push({ delete: to - from });
        }
        if (insert !== '') {
          // The new text takes the marks of the first character it replaces.
          for (let operation = operations[index]; operation !== undefined; operation = operations[index]) {
            if (from < position + lengthOf(operation)) {
              break;
            }
            position += lengthOf(operation);
            index += 1;
          }
          insertions.push({ insert, attributes: { ...(operations[index]?.attributes ?? {}) } });
        }
        kept = to;
      }
      if (deletions.some((operation) => 'delete' in operation)) {
        text.applyDelta(deletions);
      }
      if (insertions.some((operation) => 'insert' in operation)) {
        text.applyDelta(insertions);
      }
    }
  };

  const selection = (block: EditorNode, start: number, end: number): YjsSelection => {
    applyReplacements();
    const pieces = textPieces(textRuns(elementOf(block)), start, end);
    const first = pieces[0];
    const last = pieces.at(-1);
    if (first === undefined || last === undefined) {
      throw new LiveUnconfirmedError('The quoted text is no longer in the live document; re-read the page.');
    }
    return { anchor: positionOf(first.text, first.from), head: positionOf(last.text, last.to) };
  };

  const waitFor = (test: (current: EditorNode) => boolean, timeoutMs: number) =>
    new Promise<boolean>((resolve) => {
      // An update can leave the document nested too deeply to read. It has not passed the test then, and a later
      // update may make it readable again; throwing from the update handler would end the process.
      const check = () => {
        try {
          return test(readDocument(fragment, new Map()));
        } catch {
          return false;
        }
      };
      if (check()) {
        resolve(true);
        return;
      }
      const timer = setTimeout(() => {
        ydoc.off('update', onUpdate);
        resolve(false);
      }, timeoutMs);
      const onUpdate = () => {
        if (check()) {
          clearTimeout(timer);
          ydoc.off('update', onUpdate);
          resolve(true);
        }
      };
      ydoc.on('update', onUpdate);
    });

  const updateMarks = (
    type: string,
    matches: (attrs: Record<string, unknown>) => boolean,
    next: (attrs: Record<string, unknown>) => Record<string, unknown> | null,
  ): number => {
    applyReplacements();
    let changed = 0;
    ydoc.transact(() => {
      for (const text of allTexts(fragment)) {
        // One delta changes every piece in a single pass over the text. Formatting each piece on its own searched
        // the text again for each, which took seconds on a text cut into thousands of pieces.
        const delta: { retain: number; attributes?: Record<string, unknown> }[] = [];
        let unchanged = 0;
        for (const operation of deltaOf(text)) {
          const length = lengthOf(operation);
          const marks = Object.entries(operation.attributes ?? {}).flatMap(([name, attrs]): [string, unknown][] =>
            markName(name) === type && isRecord(attrs) && matches(attrs) ? [[name, next(attrs)]] : [],
          );
          if (marks.length === 0) {
            unchanged += length;
            continue;
          }
          if (unchanged > 0) {
            delta.push({ retain: unchanged });
          }
          unchanged = 0;
          delta.push({ retain: length, attributes: Object.fromEntries(marks) });
          changed += marks.length;
        }
        if (delta.length > 0) {
          text.applyDelta(delta);
        }
      }
    });
    return changed;
  };

  const replace = (block: EditorNode, start: number, end: number, newText: string) => {
    const element = elementOf(block);
    if (end > (layouts.get(element)?.lowest ?? Infinity)) {
      applyReplacements();
    }
    const layout = layouts.get(element) ?? { runs: textRuns(element), lowest: Infinity };
    const pieces = textPieces(layout.runs, start, end);
    if (pieces.length === 0) {
      throw new LiveUnconfirmedError('The matched text is no longer in the live document; re-read the page.');
    }
    for (const [index, piece] of pieces.entries()) {
      const replacements = waiting.get(piece.text) ?? [];
      replacements.push({ from: piece.from, to: piece.to, insert: index === 0 ? newText : '' });
      waiting.set(piece.text, replacements);
    }
    layouts.set(element, { runs: layout.runs, lowest: start });
    if (!changing) {
      applyReplacements();
    }
  };

  const transact = (change: () => void) =>
    ydoc.transact(() => {
      changing = true;
      try {
        change();
      } finally {
        changing = false;
        applyReplacements();
      }
    });

  const sectionChanged = () =>
    new LiveUnconfirmedError('The section changed in the live document while editing; re-read the page.');

  const indexOf = (block: EditorNode) => {
    const index = fragment.toArray().indexOf(elementOf(block));
    if (index === -1) {
      throw sectionChanged();
    }
    return index;
  };

  const insertElements = (parent: Y.XmlFragment | Y.XmlElement, start: number, nodes: EditorNode[]) => {
    applyReplacements();
    refuseDeepNodes(nodes, parent instanceof Y.XmlElement ? depthOf(parent) + 1 : 1);
    let index = start;
    for (const node of nodes) {
      const element = new Y.XmlElement(node.type);
      parent.insert(index, [element]);
      setAttributes(element, node.attrs ?? {});
      fillElement(element, node.content ?? []);
      index += 1;
    }
  };

  const insertBlocks = (after: EditorNode | undefined, nodes: EditorNode[]) => {
    insertElements(fragment, after === undefined ? 0 : indexOf(after) + 1, nodes);
  };

  const insertChildren = (parent: EditorNode, index: number, nodes: EditorNode[]) => {
    const element = elementOf(parent);
    if (index < 0 || index > element.length) {
      throw new LiveUnconfirmedError('The live document changed shape while editing; re-read the page.');
    }
    insertElements(element, index, nodes);
  };

  // One pass finds where every block is, and blocks next to each other go in one delete. Looking each block up and
  // deleting it on its own read the document again for each, which took seconds on a section of thousands of blocks.
  const deleteBlocks = (nodes: EditorNode[]) => {
    applyReplacements();
    const positions = new Map<unknown, number>(fragment.toArray().map((child, index) => [child, index]));
    const indexes = new Set(
      nodes.map((node) => {
        const index = positions.get(elementOf(node));
        if (index === undefined) {
          throw sectionChanged();
        }
        return index;
      }),
    );
    const descending = [...indexes].sort((first, second) => second - first);
    let run = 0;
    for (const [position, index] of descending.entries()) {
      run += 1;
      if (descending[position + 1] !== index - 1) {
        fragment.delete(index, run);
        run = 0;
      }
    }
  };

  const confirm = (timeoutMs: number) =>
    new Promise<void>((resolve, reject) => {
      if (provider.unsyncedChanges === 0) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        provider.off('unsyncedChanges', onChange);
        reject(
          new LiveUnconfirmedError(
            `The edit was sent but Docmost did not confirm it within ${timeoutMs / 1000} s; re-read the page before trying again.`,
          ),
        );
      }, timeoutMs);
      const onChange = () => {
        if (provider.unsyncedChanges === 0) {
          clearTimeout(timer);
          provider.off('unsyncedChanges', onChange);
          resolve();
        }
      };
      provider.on('unsyncedChanges', onChange);
    });

  return {
    document,
    replace,
    insertBlocks,
    insertChildren,
    deleteBlocks,
    selection,
    waitFor,
    updateMarks,
    canEdit,
    transact,
    confirm,
    close: destroy,
  };
};

type SocketListener = ((event: Event) => void) | { handleEvent: (event: Event) => void };

// Hocuspocus decodes each frame, and calls the handlers of a connection, inside a listener of the socket, where a
// throw would end the process. This socket gives what a listener throws to `report` instead.
const guardedWebSocket = (report: (error: unknown) => void) => {
  const guards = new WeakMap<SocketListener, (event: Event) => void>();
  const guardOf = (listener: SocketListener) => {
    const known = guards.get(listener);
    if (known !== undefined) {
      return known;
    }
    const guard = (event: Event) => {
      try {
        if (typeof listener === 'function') {
          listener(event);
        } else {
          listener.handleEvent(event);
        }
      } catch (error) {
        report(error);
      }
    };
    guards.set(listener, guard);
    return guard;
  };
  return class extends WebSocket {
    addEventListener(type: string, listener: SocketListener, options?: boolean | AddEventListenerOptions) {
      super.addEventListener(type, guardOf(listener), options);
    }

    removeEventListener(type: string, listener: SocketListener, options?: boolean | EventListenerOptions) {
      super.removeEventListener(type, guards.get(listener) ?? listener, options);
    }
  };
};

export const openLiveDocument = (options: {
  url: string;
  pageId: string;
  token: string;
  timeoutMs: number;
  readOnly?: boolean;
}) =>
  new Promise<LiveDocument>((resolve, reject) => {
    const ydoc = new Y.Doc();
    let settled = false;
    let canEdit = true;
    const fail = (error: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      try {
        destroy();
      } catch {
        // The failure is reported whether or not the connection could be taken down.
      }
      reject(error);
    };
    // What a handler throws fails the connection, or is dropped once the document is open; it never leaves the
    // handler, which runs where a throw would end the process.
    const failUnreadable = (error: unknown) =>
      fail(
        error instanceof LiveRefusedError || error instanceof LiveUnavailableError
          ? error
          : new LiveUnavailableError(
              `the live-editing connection sent data that could not be read (${error instanceof Error ? error.message : String(error)})`,
            ),
      );
    const guarded =
      <Arguments extends unknown[]>(handler: (...values: Arguments) => void) =>
      (...values: Arguments) => {
        try {
          handler(...values);
        } catch (error) {
          failUnreadable(error);
        }
      };
    const timer = setTimeout(
      () =>
        fail(new LiveUnavailableError(`the live-editing connection did not sync within ${options.timeoutMs / 1000} s`)),
      options.timeoutMs,
    );
    const socket = new HocuspocusProviderWebsocket({
      url: options.url,
      maxAttempts: 1,
      WebSocketPolyfill: guardedWebSocket(failUnreadable),
      onMaxAttemptsFailed: guarded(() =>
        fail(new LiveUnavailableError('the live-editing connection could not be opened')),
      ),
    });
    const destroy = () => {
      provider.destroy();
      socket.destroy();
      ydoc.destroy();
    };
    const provider = new HocuspocusProvider({
      websocketProvider: socket,
      name: `page.${options.pageId}`,
      document: ydoc,
      token: options.token,
      awareness: null,
      onAuthenticationFailed: guarded(({ reason }) =>
        fail(new LiveRefusedError(`Docmost refused the live-editing connection: ${reason}`)),
      ),
      onAuthenticated: guarded(({ scope }) => {
        canEdit = scope !== 'readonly';
        if (!canEdit && !options.readOnly) {
          fail(new LiveRefusedError('This account can only view the page, so it cannot edit it.'));
        }
      }),
      onClose: guarded(({ event }) =>
        fail(new LiveUnavailableError(`the live-editing connection closed (code ${event.code})`)),
      ),
      onSynced: guarded(({ state }) => {
        if (!state || settled) {
          return;
        }
        // Reading the document can refuse it, so the connection is settled only once it has been read.
        const live = createLiveDocument(provider, ydoc, destroy, canEdit);
        settled = true;
        clearTimeout(timer);
        resolve(live);
      }),
    });
    provider.attach();
  });
