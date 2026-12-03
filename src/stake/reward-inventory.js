import { z } from 'zod';
import { isTracAddress } from '../core/addresses.js';
import { sha256Hex, stableJSON } from '../core/canonical.js';
import { verifyCertificate, verifyFact } from './certificates.js';

const uint = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const hex = z.string().regex(/^[0-9a-f]{64}$(?![\s\S])/);
const units = z.string().regex(/^(0|[1-9][0-9]{0,30})$(?![\s\S])/);
export const MAX_REWARD_PIECES = 5000;
export const inventorySchema = z.object({ height: uint, blockHash: hex, accounts: z.array(z.object({
  address: z.string().refine(a => a === a.toLowerCase() && isTracAddress(a)),
  pieces: z.array(z.object({ unitId: hex, generation: uint, principalReset: units, purpose: z.enum(['buyer', 'seller']),
    state: z.enum(['free', 'reserved', 'withdrawing', 'decided-buyer', 'decided-seller', 'retired']) }).strict()).max(200),
}).strict()).max(MAX_REWARD_PIECES) }).strict();

export function inventoryFact(context, body) {
  return { v: 1, networkId: context.networkId, venueKey: context.venueKey, epochId: context.epoch.id, kind: 'inventory', body };
}

export const inventoryProofDigest = proof => sha256Hex(stableJSON(proof));

function inventoryRows(inventory) {
  if (new Set(inventory.accounts.map(a => a.address)).size !== inventory.accounts.length) throw new Error('Duplicate reward address');
  const rows = new Map();
  for (const { address, pieces } of inventory.accounts) for (const piece of pieces) {
    if (rows.has(piece.unitId)) throw new Error('Duplicate stake piece');
    rows.set(piece.unitId, { address, piece, key: stableJSON([address, piece]) });
  }
  if (rows.size > MAX_REWARD_PIECES) throw new Error('Reward inventory exceeds piece cap');
  return rows;
}

export function verifyInventoryObservation(vote, context, head, signer) {
  if (!context.epoch.members.some(member => member.dexKey === signer)) throw new Error('Original reward member required');
  const fact = verifyFact(vote, context, 'reward-inventory', signer);
  const inventory = inventorySchema.parse(fact.body);
  if (inventory.height !== head.height || inventory.blockHash !== head.blockHash) throw new Error('Reward inventory block differs');
  return inventoryRows(inventory);
}

// Every piece needs three distinct original members to report its exact owner, generation, principal, purpose and state.
// The same committee need not support every piece. A member's signature covers only its own observation.
export function verifyInventoryProof(proof, context, retained, head) {
  const contexts = new Map([context, ...retained].map(c => [c.epoch.id, c]));
  if (contexts.size !== retained.length + 1 || !Array.isArray(proof) || proof.length !== contexts.size)
    throw new Error('Reward proof requires each original committee');
  const accounts = new Map(), omittedAccounts = new Set(), omittedPieces = new Set(), disagreements = new Map();
  for (const { epochId, votes } of proof) {
    const original = contexts.get(epochId), epoch = original?.epoch;
    if (!original || original.networkId !== context.networkId || original.venueKey !== context.venueKey ||
        epoch.n !== 4 || epoch.k !== 3 || epoch.maxFaulty !== 1 || epoch.members.length !== 4 ||
        new Set(epoch.members.map(m => m.dexKey)).size !== 4) throw new Error('Invalid original reward committee');
    contexts.delete(epochId);
    if (!Array.isArray(votes) || votes.length < 3 || votes.length > 4 || new Set(votes.map(v => v?.from)).size !== votes.length)
      throw new Error('Reward inventory proof requires three distinct original members');
    const observations = votes.map(vote => ({ from: vote.from, rows: verifyInventoryObservation(vote, original, head, vote.from) }));
    const candidates = new Map();
    for (const { rows } of observations) for (const [unitId, row] of rows) {
      const variants = candidates.get(unitId) ?? new Map();
      const variant = variants.get(row.key) ?? { ...row, votes: 0 };
      variant.votes++; variants.set(row.key, variant); candidates.set(unitId, variants);
    }
    for (const [unitId, variants] of candidates) {
      const agreed = [...variants.values()].find(row => row.votes >= 3);
      if (agreed) {
        const pieces = accounts.get(agreed.address) ?? [];
        pieces.push(agreed.piece); accounts.set(agreed.address, pieces);
      } else {
        omittedPieces.add(unitId);
        for (const row of variants.values()) omittedAccounts.add(row.address);
      }
      for (const { from, rows } of observations) {
        const row = rows.get(unitId);
        let reason = row ? 'reportedOmittedPieces' : 'missingOmittedPieces';
        if (agreed) {
          if (row?.key === agreed.key) continue;
          reason = row ? 'differentPieces' : 'missingPieces';
        }
        const counts = disagreements.get(from) ?? { missingPieces: 0, differentPieces: 0, reportedOmittedPieces: 0, missingOmittedPieces: 0 };
        counts[reason]++; disagreements.set(from, counts);
      }
    }
  }
  const inventory = inventorySchema.parse({ height: head.height, blockHash: head.blockHash,
    accounts: [...accounts].sort(([a], [b]) => a.localeCompare(b))
      .map(([address, pieces]) => ({ address, pieces: pieces.sort((a, b) => a.unitId.localeCompare(b.unitId)) })) });
  inventoryRows(inventory);
  const omissions = { omittedAccounts: omittedAccounts.size, omittedPieces: omittedPieces.size,
    members: [...disagreements].sort(([a], [b]) => a.localeCompare(b)).map(([key, counts]) => ({ dexKeyPrefix: key.slice(0, 4), ...counts })) };
  return { inventory, omissions };
}

export function verifyCheckpointInventory({ inventoryCertificate, inventoryProof }, context, retained, head) {
  if (head.inventoryProofDigest === undefined) {
    if (inventoryProof !== undefined) throw new Error('Reward inventory proof is not bound to the checkpoint');
    return { fact: verifyCertificate(inventoryCertificate, context, 'inventory') };
  }
  if (inventoryCertificate !== undefined || !Array.isArray(inventoryProof) || inventoryProofDigest(inventoryProof) !== head.inventoryProofDigest)
    throw new Error('Reward inventory proof differs from the checkpoint');
  const { inventory, omissions } = verifyInventoryProof(inventoryProof, context, retained, head);
  return { fact: inventoryFact(context, inventory), omissions };
}
