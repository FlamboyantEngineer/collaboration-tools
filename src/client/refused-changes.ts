import {
  applyUpdate,
  createContentIds,
  createID,
  createIdSet,
  decodeUpdate,
  diffIdSet,
  Doc,
  encodeStateAsUpdate,
  GC,
  type IdSet,
  intersectUpdateWithContentIds,
  Item,
  iterateStructsByIdSet,
  undoContentIds,
  UpdateEncoderV1,
  writeIdSet,
} from '@y/y';
import * as encoding from 'lib0/encoding';
import type { UnconfirmedChange } from './unconfirmed-updates.js';

type Struct = ReturnType<typeof decodeUpdate>['structs'][number];

// A map attribute's newest entry is its value, deleted or not, so a deleted entry in the fill would
// hide the value the room holds. Each attribute value the change set is found in the writer's
// document, since an update names an entry's key only when it set a key nobody had set before.
function attributeEntries(doc: Doc, inserts: IdSet): IdSet {
  const entries = createIdSet();
  doc.transact((transaction) =>
    iterateStructsByIdSet(transaction, inserts, (struct) => {
      if (struct instanceof Item && struct.parentSub !== null)
        entries.add(struct.id.client, struct.id.clock, struct.length);
    }),
  );
  return entries;
}

// Writes structs in the update format, each writer's in one run from its first clock.
function encodeStructs({ structs, ds }: ReturnType<typeof decodeUpdate>): Uint8Array {
  const encoder = new UpdateEncoderV1();
  const runs = new Map<number, Struct[]>();
  for (const struct of structs) {
    const run = runs.get(struct.id.client) ?? [];
    run.push(struct);
    runs.set(struct.id.client, run);
  }
  encoding.writeVarUint(encoder.restEncoder, runs.size);
  for (const [client, run] of runs) {
    encoding.writeVarUint(encoder.restEncoder, run.length);
    encoder.writeClient(client);
    encoding.writeVarUint(encoder.restEncoder, run[0]?.id.clock ?? 0);
    for (const struct of run) struct.write(encoder, 0, 0);
  }
  writeIdSet(encoder, ds);
  return encoder.toUint8Array();
}

// The fill with each attribute value collected: it takes its place in the writer's clock, and
// nothing in the document, so it is not deleted either (COLLAB-CLIENT-3.5).
function collectAttributes(fill: Uint8Array, entries: IdSet): Uint8Array {
  if (entries.isEmpty()) return fill;
  const decoded = decodeUpdate(fill);
  const structs = decoded.structs.map((struct) =>
    entries.has(struct.id.client, struct.id.clock)
      ? new GC(createID(struct.id.client, struct.id.clock), struct.length)
      : struct,
  );
  return encodeStructs({ structs, ds: diffIdSet(decoded.ds, entries) });
}

/**
 * The fill of a change the room refused (COLLAB-CLIENT-3.5): the change's own insertions as
 * deleted content, and the map attribute values it set as collected content, without what it
 * deleted, or `null` for a change that inserted nothing. A writer's later updates take their
 * places after the refused change's, so the room needs those places to take them; the fill gives
 * them with nothing to show, and nothing of what was refused.
 * Content built inside the refused insertions arrives deleted with them.
 */
export function encodeFill(change: UnconfirmedChange): Uint8Array | null {
  const { inserts } = change.ids;
  if (inserts.isEmpty()) return null;
  const undone = new Doc({ gc: false });
  const collected = new Doc();
  try {
    applyUpdate(undone, encodeStateAsUpdate(change.doc));
    undoContentIds(undone, createContentIds(inserts));
    // The undo keeps what it deletes; a fresh copy collects it, so the fill holds no refused text.
    applyUpdate(collected, encodeStateAsUpdate(undone));
    const fill = intersectUpdateWithContentIds(
      encodeStateAsUpdate(collected),
      createContentIds(inserts, inserts),
    );
    return collectAttributes(fill, attributeEntries(undone, inserts));
  } finally {
    undone.destroy();
    collected.destroy();
  }
}
