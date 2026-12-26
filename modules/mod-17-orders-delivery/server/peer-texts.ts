import { msg } from '../shared/i18n.js';

/**
 * What MOD-03 and MOD-13 refuse with, in their words: it is shown here with the
 * delivery note or the import it stopped, and only a text this module knows has
 * a translation on its screens. One that is reworded over there is shown in
 * English until it is reworded here.
 */
export const PEER_TEXTS = [
  msg('The goods cannot be issued'),
  msg('The stock cannot be reserved'),
  msg('There is no warehouse {warehouseCode}'),
  msg('There is no product with SKU {sku}'),
  msg('Only {level} of {sku} in {warehouseCode}, not {quantity}'),
  msg('Only {usable} of {sku} in {warehouseCode} are free ({level} on hand, {heldForOthers} reserved for other orders), not {quantity}'),
  msg('{reference} was cancelled — it issues nothing any more'),
  msg('Offer not found'),
  msg('Only an accepted offer can be billed — this one is {status}'),
  ...[msg('draft'), msg('sent'), msg('rejected'), msg('withdrawn'), msg('superseded'), msg('expired')],
];
