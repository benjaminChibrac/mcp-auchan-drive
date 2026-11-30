import { attr, decode } from './html-utils.js';

export const SHOPPING_LISTS_PATH = '/client/mes-listes-de-courses';

export interface ShoppingListSummary {
  id: string;
  name: string;
}

export interface ShoppingListItem {
  productId: string;
  name: string;
  format?: string;
  available: boolean;
  offer?: { id: string; sellerId: string; sellerType: string };
}

export interface ShoppingList extends ShoppingListSummary {
  items: ShoppingListItem[];
}

function label(html: string): string {
  return decode(html.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

export function parseShoppingListLinks(html: string): ShoppingListSummary[] {
  const lists: ShoppingListSummary[] = [];
  for (const [, tag, text] of html.matchAll(/(<a\b[^>]*\bbtnContent__name\b[^>]*>)([\s\S]*?)<\/a>/g)) {
    const href = attr(tag, 'href');
    const id = href?.match(/^\/client\/mes-listes-de-courses\/([\da-f-]{36})$/i)?.[1];
    if (id) lists.push({ id, name: label(text) });
  }
  return lists;
}

export function parseShoppingListsPage(html: string): ShoppingListSummary[] {
  if (!html.includes('class="wishlist__content"') || !html.includes('/wishlist/modal/new-list')) {
    throw new Error('Page Mes listes introuvable. Vérifiez la session Auchan.');
  }
  return parseShoppingListLinks(html);
}

export function parseShoppingListPage(html: string, id: string): ShoppingList {
  const breadcrumb = html.match(/<span\b[^>]*\bbreadcrumb__current\b[^>]*>([\s\S]*?)<\/span>/)?.[1];
  if (breadcrumb === undefined || !html.includes('class="wishlist__content"')) {
    throw new Error('Liste Auchan introuvable. Vérifiez la session et l’identifiant de la liste.');
  }

  const deleteButton = html.match(/<button\b[^>]*\bwishlist__deleteThisList\b[^>]*>/)?.[0];
  const listName = deleteButton && attr(deleteButton, 'data-list-name');
  const name = listName ? decode(listName) : label(breadcrumb).replace(/\s*\(\d+ produits?\)$/, '');
  const items: ShoppingListItem[] = [];

  for (const [, article, content] of html.matchAll(/(<article\b[^>]*\bshopping_list_detail\b[^>]*>)([\s\S]*?)<\/article>/g)) {
    const productId = attr(article, 'data-id');
    const description = content.match(/<p\b[^>]*\bproduct-thumbnail__description\b[^>]*>([\s\S]*?)<\/p>/)?.[1];
    const removeButton = content.match(/<button\b[^>]*\bproductRemoveFromList\b[^>]*>/)?.[0];
    const removeLabel = removeButton && attr(removeButton, 'aria-label');
    const name = description ? label(description) : decode(removeLabel ?? '').replace(/^Supprimer le produit\s*:\s*| de la liste$/g, '');
    if (!productId || !name) throw new Error('Impossible de lire une référence dans la liste Auchan.');

    const format = content.match(/<span\b[^>]*\bproduct-attribute\b[^>]*>([\s\S]*?)<\/span>/)?.[1];
    const selector = content.match(/<div\b[^>]*\bqa2c-wrapper\b[^>]*>/)?.[0] ?? '';
    const offerId = attr(selector, 'data-offer-id');
    const sellerId = attr(selector, 'data-seller-id');
    const sellerType = attr(selector, 'data-seller-type');
    const stock = attr(selector, 'data-stock');
    const offer = offerId && sellerId && sellerType && attr(selector, 'data-product-id') === productId
      && attr(selector, 'data-delivery-channel') === 'PICK_UP' && attr(selector, 'data-disable-button') === 'false'
      && (stock === undefined || Number(stock) > 0)
      ? { id: offerId, sellerId, sellerType }
      : undefined;

    items.push({ productId, name, format: format && label(format), available: Boolean(offer), offer });
  }
  return { id, name, items };
}
