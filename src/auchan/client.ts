/**
 * client.ts — Client HTTP Auchan Drive
 *
 * Orchestre :
 *   - Throttler  : sérialisation des requêtes + retry anti-DataDome
 *   - CookieProvider : auth cookie (relecture Chrome si 403)
 *   - parser.ts  : HTML search → SearchProduct[]
 *   - cart-mapper.ts : JSON GET /cart → Cart
 */

import type { CookieProvider, Cart, FavoriteProduct, OrderPeriod, OrderDetail } from '../types.js';
import { Throttler } from './throttle.js';
import { parseSearchResults, type SearchProduct } from './parser.js';
import { mapCart, extractCartId } from './cart-mapper.js';
import { parseLoyaltyPage, type LoyaltyInfo } from './loyalty-parser.js';
import { parseFavoritesPage } from './favorites-parser.js';
import { parseOrdersPage, type Order } from './orders-parser.js';
import { parseLoyaltyHistoryPage, type LoyaltyTransaction } from './loyalty-history-parser.js';
import { parseOrderDetailPage } from './order-detail-parser.js';
import {
  parseShoppingListLinks, parseShoppingListPage, parseShoppingListsPage, SHOPPING_LISTS_PATH,
  type ShoppingList, type ShoppingListSummary,
} from './shopping-list-parser.js';

// ─── Types internes ───────────────────────────────────────────────────────────

interface HttpError extends Error { status: number; }

interface RawCartLine {
  id: string;
  productId: string;
  offerId: string;
  desiredQuantity: number;
  desiredType: string;
  offering?: {
    actualQuantity?: number;
    context?: {
      seller?: { id: string; type: string };
    };
  };
}

interface RawCartInner {
  id: string;
  items?: RawCartLine[];
}

interface RawCartResponse {
  cart?: { cart?: RawCartInner };
}

// ─── AuchanClient ─────────────────────────────────────────────────────────────

export class AuchanClient {
  private listCartWrites: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly cookieProvider: CookieProvider,
    private readonly throttler: Throttler,
    private readonly baseUrl = 'https://www.auchan.fr',
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  // ── Requête HTTP de base (via throttler) ────────────────────────────────────

  private async request(url: string, init: RequestInit = {}): Promise<Response> {
    return this.throttler.run(async () => {
      const cookie = await this.cookieProvider.getCookie();
      const headers: Record<string, string> = {
        Cookie: cookie,
        'X-Requested-With': 'XMLHttpRequest',
        ...(init.headers as Record<string, string> | undefined),
      };

      const response = await this.fetchFn(url, { ...init, headers });

      if (!response.ok) {
        // 403 DataDome → invalider le cache de cookies pour le prochain retry
        if (response.status === 403) {
          this.cookieProvider.invalidate();
        }
        // Capture the response body to help diagnose unexpected errors (e.g. 404 on /boutique/promos)
        let body = '';
        try {
          const text = await response.clone().text();
          // Strip HTML tags and collapse whitespace for readability; cap at 300 chars
          body = text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300);
        } catch { /* ignore body read errors */ }
        const detail = body ? ` — ${body}` : '';
        const err = new Error(`HTTP ${response.status}: ${response.statusText}${detail} [url: ${url}]`) as HttpError;
        err.status = response.status;
        throw err;
      }

      return response;
    });
  }

  // ── Extraction du consentId depuis le cookie header ─────────────────────────

  private extractConsentId(cookieHeader: string): string {
    const m = cookieHeader.match(/lark-consentId=([^;]+)/);
    return m?.[1] ?? '';
  }

  // ── GET /cart (raw JSON) — réutilisé par les mutations ─────────────────────

  private async getCartRaw(): Promise<RawCartResponse> {
    const response = await this.request(`${this.baseUrl}/cart`, {
      headers: { Accept: 'application/json' },
    });
    return response.json() as Promise<RawCartResponse>;
  }

  // ── API publique ────────────────────────────────────────────────────────────

  /** Recherche de produits dans le catalogue Drive. */
  async search(query: string): Promise<SearchProduct[]> {
    const response = await this.request(
      `${this.baseUrl}/recherche?text=${encodeURIComponent(query)}`,
      { headers: { Accept: 'text/html' } },
    );
    return parseSearchResults(await response.text());
  }

  /** Recherche de produits en promotion sur le drive actif. */
  async searchPromos(query?: string, category?: string): Promise<SearchProduct[]> {
    const params = new URLSearchParams();
    if (query) params.set('text', query);
    if (category) params.set('category', category);
    const qs = params.toString();
    const url = `${this.baseUrl}/boutique/promos${qs ? `?${qs}` : ''}`;
    const response = await this.request(url, { headers: { Accept: 'text/html' } });
    return parseSearchResults(await response.text());
  }

  /** Lecture du panier courant. */
  async getCart(): Promise<Cart> {
    return mapCart(await this.getCartRaw());
  }

  /** Informations du programme de fidélité (cagnotte, carte, Jour W!, défis). */
  async getLoyaltyInfo(): Promise<LoyaltyInfo> {
    const response = await this.request(`${this.baseUrl}/fidelite/accueil`, {
      headers: { Accept: 'text/html' },
    });
    return parseLoyaltyPage(await response.text());
  }

  /** Liste des produits favoris (achetés régulièrement) groupés par catégorie. */
  async getFavorites(): Promise<FavoriteProduct[]> {
    const response = await this.request(`${this.baseUrl}/client/mes-produits-preferes`, {
      headers: { Accept: 'text/html' },
    });
    return parseFavoritesPage(await response.text());
  }

  async getShoppingLists(): Promise<ShoppingListSummary[]> {
    const response = await this.request(`${this.baseUrl}${SHOPPING_LISTS_PATH}`, {
      headers: { Accept: 'text/html' },
    });
    return parseShoppingListsPage(await response.text());
  }

  async getShoppingList(listId: string): Promise<ShoppingList> {
    const response = await this.request(`${this.baseUrl}${SHOPPING_LISTS_PATH}/${encodeURIComponent(listId)}`, {
      headers: { Accept: 'text/html' },
    });
    return parseShoppingListPage(await response.text(), listId);
  }

  async createShoppingList(name: string): Promise<ShoppingListSummary> {
    const { fragment } = await this.postShoppingListForm('list-new/', { listName: name });
    const created = typeof fragment === 'string' ? parseShoppingListLinks(fragment) : [];
    if (created.length !== 1) {
      throw new Error('Création de la liste non confirmée par Auchan. Vérifiez Mes listes avant de réessayer.');
    }
    return created[0];
  }

  async addToShoppingList(listId: string, productId: string): Promise<ShoppingList> {
    await this.postShoppingListForm('list-add-item/', { wishlistId: listId, productId });
    const list = await this.getShoppingList(listId);
    if (!list.items.some((item) => item.productId === productId)) {
      throw new Error('Auchan n’a pas confirmé l’ajout du produit à la liste.');
    }
    return list;
  }

  async removeFromShoppingList(listId: string, productId: string): Promise<ShoppingList> {
    await this.postShoppingListForm('list-remove-item', { wishlistId: listId, productId });
    const list = await this.getShoppingList(listId);
    if (list.items.some((item) => item.productId === productId)) {
      throw new Error('Auchan n’a pas confirmé le retrait du produit de la liste.');
    }
    return list;
  }

  private async postShoppingListForm(endpoint: string, fields: Record<string, string>): Promise<{ fragment?: unknown }> {
    const response = await this.request(`${this.baseUrl}/wishlist/ajax/${endpoint}`, {
      method: 'POST',
      redirect: 'error',
      headers: { Accept: 'application/json' },
      body: new URLSearchParams(fields),
    });
    return response.json() as Promise<{ fragment?: unknown }>;
  }

  async addListItemToCart(listId: string, productId: string, quantity = 1, storeId?: string): Promise<Cart> {
    const list = await this.getShoppingList(listId);
    const item = list.items.find((entry) => entry.productId === productId);
    if (!item) throw new Error(`Produit absent de la liste ${list.name}.`);
    const offer = item.offer;
    if (!offer) throw new Error(`${item.name} est indisponible dans le Drive sélectionné sur Auchan.fr.`);
    if (storeId && storeId !== offer.sellerId) {
      throw new Error('Le Drive configuré dans le MCP diffère de celui de la session Auchan.fr. Alignez les deux Drives.');
    }

    const write = this.listCartWrites.then(() =>
      this.addToCart(productId, offer.id, offer.sellerId, offer.sellerType, quantity, true),
    );
    this.listCartWrites = write.catch(() => undefined);
    return write;
  }

  /** Historique des commandes drive. */
  async getOrders(period: OrderPeriod = '3months'): Promise<Order[]> {
    const queryString = this.buildOrdersPeriodQuery(period);
    const response = await this.request(
      `${this.baseUrl}/client/mes-commandes?${queryString}`,
      { headers: { Accept: 'text/html' } },
    );
    return parseOrdersPage(await response.text());
  }

  /** Détail complet d'une commande (produits, créneau de retrait, statut). */
  async getOrderDetail(orderRef: string, orderNumber: string): Promise<OrderDetail> {
    const response = await this.request(
      `${this.baseUrl}/client/mes-commandes/${orderRef}/${orderNumber}`,
      { headers: { Accept: 'text/html' } },
    );
    return parseOrderDetailPage(await response.text(), orderRef, orderNumber);
  }

  /** Convertit une période en query string pour l'API des commandes. */
  private buildOrdersPeriodQuery(period: OrderPeriod): string {
    switch (period) {
      case '10days':        return 'days=10';
      case '30days':        return 'days=30';
      case '3months':       return 'days=90';
      case '6months':       return 'days=180';
      case 'current_year':  return `year=${new Date().getFullYear()}`;
      case '2025':          return 'year=2025';
      case '2024':          return 'year=2024';
    }
  }


  /** Historique des transactions de cagnotte (3 derniers mois). */
  async getLoyaltyHistory(): Promise<LoyaltyTransaction[]> {
    const response = await this.request(`${this.baseUrl}/fidelite/ma-carte/historique`, {
      headers: { Accept: 'text/html' },
    });
    return parseLoyaltyHistoryPage(await response.text());
  }

  /** Ajout d'un produit au panier (sans id — article nouveau). */
  async addToCart(
    productId: string,
    offerId: string,
    sellerId: string,
    sellerType: string,
    quantity = 1,
    incrementExisting = false,
  ): Promise<Cart> {
    const [raw, cookie] = await Promise.all([
      this.getCartRaw(),
      this.cookieProvider.getCookie(),
    ]);

    const existing = incrementExisting
      ? raw.cart?.cart?.items?.find((line) => line.productId === productId && line.offerId === offerId)
      : undefined;
    const desiredQuantity = (existing?.desiredQuantity ?? 0) + quantity;
    const body = JSON.stringify({
      cartId: extractCartId(raw),
      items: [{
        ...(existing && { id: existing.id }),
        productId,
        offerId,
        sellerId,
        sellerType,
        desiredQuantity,
        desiredType: 'DEFAULT',
      }],
      consentId: this.extractConsentId(cookie),
      reservationId: null,
      mbaAvailabilityNeeded: true,
    });

    const response = await this.request(`${this.baseUrl}/cart/update`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body,
    });
    const updated = await response.json() as RawCartResponse;
    if (incrementExisting && !updated.cart?.cart?.items?.some((line) =>
      line.productId === productId && line.offerId === offerId && line.desiredQuantity === desiredQuantity
      && (line.offering?.actualQuantity ?? desiredQuantity) === desiredQuantity,
    )) {
      throw new Error('Auchan n’a pas confirmé la quantité demandée. Consultez le panier avant de réessayer.');
    }
    return mapCart(updated);
  }

  /** Mise à jour de la quantité d'un article déjà dans le panier. */
  async updateQuantity(productId: string, quantity: number): Promise<Cart> {
    if (quantity === 0) return this.removeFromCart(productId);

    const [raw, cookie] = await Promise.all([
      this.getCartRaw(),
      this.cookieProvider.getCookie(),
    ]);

    const line = this.findLine(raw, productId);
    const body = JSON.stringify({
      cartId: extractCartId(raw),
      items: [{
        id: line.id,
        productId,
        offerId: line.offerId,
        sellerId: line.offering?.context?.seller?.id ?? '',
        sellerType: line.offering?.context?.seller?.type ?? 'GROCERY',
        desiredQuantity: quantity,
        desiredType: 'DEFAULT',
      }],
      consentId: this.extractConsentId(cookie),
      reservationId: null,
      mbaAvailabilityNeeded: true,
    });

    const response = await this.request(`${this.baseUrl}/cart/update`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body,
    });
    return mapCart(await response.json());
  }

  /** Suppression d'un article du panier (desiredQuantity: 0). */
  async removeFromCart(productId: string): Promise<Cart> {
    const [raw, cookie] = await Promise.all([
      this.getCartRaw(),
      this.cookieProvider.getCookie(),
    ]);

    const line = this.findLine(raw, productId);
    const body = JSON.stringify({
      cartId: extractCartId(raw),
      items: [{
        id: line.id,
        productId,
        offerId: line.offerId,
        sellerId: line.offering?.context?.seller?.id ?? '',
        sellerType: line.offering?.context?.seller?.type ?? 'GROCERY',
        desiredQuantity: 0,
        desiredType: 'DEFAULT',
      }],
      consentId: this.extractConsentId(cookie),
      reservationId: null,
      mbaAvailabilityNeeded: true,
    });

    const response = await this.request(`${this.baseUrl}/cart/update`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body,
    });
    return mapCart(await response.json());
  }

  // ── Helpers ─────────────────────────────────────────────────────────────────

  private findLine(raw: RawCartResponse, productId: string): RawCartLine {
    const lines = raw?.cart?.cart?.items ?? [];
    const line = lines.find((l) => l.productId === productId);
    if (!line) throw new Error(`Product ${productId} not found in cart`);
    return line;
  }
}
