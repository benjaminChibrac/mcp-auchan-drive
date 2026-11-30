import { expect, it, vi } from 'vitest';
import { AuchanClient } from '../../src/auchan/client.js';
import { Throttler } from '../../src/auchan/throttle.js';

const listId = 'd7643d1a-004c-4ab0-a591-90d70aa533a7';
const productId = '4595fb90-44b4-4232-b7f8-e45312f5ee15';
const offerId = 'a3ad9f7f-5f98-5066-890b-2308abf439c1';
const sellerId = 'bc5804d5-911e-4c89-81a0-f358676d7d4a';
const listPath = `/client/mes-listes-de-courses/${listId}`;
const listLink = `<a href="${listPath}" class="btnContent__name">P&#xE2;tes &amp; riz</a>`;
const article = `<article data-id="${productId}" data-list="shopping_list_detail">
  <p class="product-thumbnail__description"><strong>AUCHAN</strong> Coquillettes</p>
  <span class="product-attribute">500g</span>
  <div class="quantity-selector qa2c-wrapper" data-product-id="${productId}"
    data-offer-id="${offerId}" data-seller-id="${sellerId}" data-seller-type="GROCERY"
    data-delivery-channel="PICK_UP" data-stock="10" data-disable-button="false"></div>
</article>`;

function listPage(contents: string) {
  return `<span class="breadcrumb__current">P&#xE2;tes &amp; riz</span>
    <main class="wishlist__content">${contents}</main>`;
}

function makeClient() {
  const fetch = vi.fn<typeof globalThis.fetch>();
  const cookies = { getCookie: async () => 'lark-consentId=consent', invalidate: () => {} };
  const client = new AuchanClient(cookies, new Throttler({ minIntervalMs: 0, jitterMs: 0 }), 'https://www.auchan.fr', fetch);
  return { fetch, client };
}

it('crée une liste nommée et vérifie les modifications sur la page Auchan', async () => {
  const { fetch, client } = makeClient();
  fetch.mockResolvedValueOnce(Response.json({ fragment: listLink }))
    .mockResolvedValueOnce(Response.json({ notifications: [] }))
    .mockResolvedValueOnce(new Response(listPage(article)))
    .mockResolvedValueOnce(Response.json({ notifications: [] }))
    .mockResolvedValueOnce(new Response(listPage('')));

  expect(await client.createShoppingList('Pâtes & riz')).toEqual({ id: listId, name: 'Pâtes & riz' });
  expect(await client.addToShoppingList(listId, productId)).toMatchObject({
    items: [{ productId, name: 'AUCHAN Coquillettes', format: '500g', available: true }],
  });
  expect((await client.removeFromShoppingList(listId, productId)).items).toEqual([]);
  const requests = fetch.mock.calls.filter(([, init]) => init?.method === 'POST');
  expect(requests.map(([url, init]) => [new URL(String(url)).pathname, String(init?.body)])).toEqual([
    ['/wishlist/ajax/list-new/', 'listName=P%C3%A2tes+%26+riz'],
    ['/wishlist/ajax/list-add-item/', `wishlistId=${listId}&productId=${productId}`],
    ['/wishlist/ajax/list-remove-item', `wishlistId=${listId}&productId=${productId}`],
  ]);
});

it('incrémente la référence exacte au panier sans recherche catalogue préalable', async () => {
  const { fetch, client } = makeClient();
  const line = { id: 'cart-line', productId, offerId, desiredQuantity: 1 };
  fetch.mockResolvedValueOnce(new Response(listPage(article)))
    .mockResolvedValueOnce(Response.json({ cart: { cart: { id: 'cart', items: [line] } } }))
    .mockResolvedValueOnce(Response.json({ cart: { cart: { id: 'cart', items: [{ ...line, desiredQuantity: 3 }] } } }));

  expect((await client.addListItemToCart(listId, productId, 2, sellerId)).items).toMatchObject([{ productId, quantity: 3 }]);
  expect(fetch.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([listPath, '/cart', '/cart/update']);
  expect(JSON.parse(String(fetch.mock.calls[2][1]?.body)).items).toMatchObject([
    { id: 'cart-line', productId, offerId, sellerId, desiredQuantity: 3 },
  ]);
});

it('laisse le panier intact si la référence est absente, indisponible ou dans un autre Drive', async () => {
  const { fetch, client } = makeClient();
  fetch.mockResolvedValueOnce(new Response(listPage('')))
    .mockResolvedValueOnce(new Response(listPage(article.replace('data-stock="10"', 'data-stock="0"'))))
    .mockResolvedValueOnce(new Response(listPage(article)));

  await expect(client.addListItemToCart(listId, productId)).rejects.toThrow('absent');
  await expect(client.addListItemToCart(listId, productId)).rejects.toThrow('indisponible');
  await expect(client.addListItemToCart(listId, productId, 1, 'another-store')).rejects.toThrow('diffère');
  expect(fetch.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([listPath, listPath, listPath]);
});
