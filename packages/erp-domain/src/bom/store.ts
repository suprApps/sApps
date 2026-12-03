/**
 * BOM persistence — TASK-ERP-020.
 * Flattens a BOMDocument into adjacency-list rows and rebuilds it. Saving is
 * atomic. Versions are immutable: saving an existing (hub, name, version) fails.
 */

import { asc, eq, inArray } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import type { ErpDb } from "../db/client.js";
import { bomDocuments, bomNodes, substitutionRules } from "../db/schema.js";
import { BOMDocumentSchema, type BOMDocument, type BOMNode } from "./schemas.js";

export class BomNotFound extends Error {
  constructor(public readonly bomId: string) {
    super(`BomNotFound: ${bomId}`);
    this.name = "BomNotFound";
  }
}

/** Validate, then store the document. Throws ZodError on invalid input. */
export function saveBom(db: ErpDb, input: unknown): BOMDocument {
  const doc = BOMDocumentSchema.parse(input) as BOMDocument;

  db.transaction((tx) => {
    tx.insert(bomDocuments)
      .values({
        bomId: doc.bomId, hubId: doc.hubId, name: doc.name, variant: doc.variant,
        version: doc.version, createdAt: doc.createdAt,
      })
      .run();

    const stack: Array<{ node: BOMNode; parent: string | null; position: number; depth: number }> = [
      { node: doc.root, parent: null, position: 0, depth: 1 },
    ];
    while (stack.length > 0) {
      const { node, parent, position, depth } = stack.pop()!;
      tx.insert(bomNodes)
        .values({
          nodeId: node.nodeId, bomId: doc.bomId, parentNodeId: parent, position, depth,
          componentId: node.componentId, quantity: node.quantity, unit: node.unit,
          unitCost: node.unitCost ?? null, portionCount: node.portionCount ?? null,
          labourMinutes: node.labourMinutes ?? null,
        })
        .run();
      for (const s of node.substitutes ?? []) {
        tx.insert(substitutionRules)
          .values({
            id: randomUUID(), nodeId: node.nodeId, substituteComponentId: s.substituteComponentId,
            priority: s.priority, condition: s.condition ?? null,
          })
          .run();
      }
      node.children.forEach((child, i) =>
        stack.push({ node: child, parent: node.nodeId, position: i, depth: depth + 1 })
      );
    }
  });

  return doc;
}

export function loadBom(db: ErpDb, bomId: string): BOMDocument {
  const head = db.select().from(bomDocuments).where(eq(bomDocuments.bomId, bomId)).get();
  if (!head) throw new BomNotFound(bomId);

  const rows = db.select().from(bomNodes).where(eq(bomNodes.bomId, bomId)).orderBy(asc(bomNodes.depth), asc(bomNodes.position)).all();
  const rules = rows.length
    ? db.select().from(substitutionRules).where(inArray(substitutionRules.nodeId, rows.map((r) => r.nodeId))).orderBy(asc(substitutionRules.priority)).all()
    : [];

  const nodes = new Map<string, BOMNode>();
  let root: BOMNode | undefined;
  for (const r of rows) {
    const node: BOMNode = {
      nodeId: r.nodeId, componentId: r.componentId, quantity: r.quantity, unit: r.unit, children: [],
      ...(r.unitCost !== null ? { unitCost: r.unitCost } : {}),
      ...(r.portionCount !== null ? { portionCount: r.portionCount } : {}),
      ...(r.labourMinutes !== null ? { labourMinutes: r.labourMinutes } : {}),
    };
    const subs = rules.filter((x) => x.nodeId === r.nodeId);
    if (subs.length) {
      node.substitutes = subs.map((s) => ({
        substituteComponentId: s.substituteComponentId, priority: s.priority,
        ...(s.condition !== null ? { condition: s.condition } : {}),
      }));
    }
    nodes.set(r.nodeId, node);
    if (r.parentNodeId === null) root = node;
    else nodes.get(r.parentNodeId)!.children.push(node); // rows are ordered by depth, then position
  }
  if (!root) throw new BomNotFound(bomId);

  return BOMDocumentSchema.parse({
    bomId: head.bomId, hubId: head.hubId, name: head.name, variant: head.variant,
    root, version: head.version, createdAt: head.createdAt,
  }) as BOMDocument;
}
