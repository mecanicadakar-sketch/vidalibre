import { useMemo, useState } from 'react';
import {
  Check,
  Edit3,
  MessageCircle,
  Minus,
  Plus,
  Search,
  Send,
  ShoppingBag,
  X,
} from 'lucide-react';
import type { BillingProfile, Product, PublicManagerProfile, StoreConfig } from '../types.ts';
import { resolveAssetUrl } from '../lib/api.ts';
import { formatMoney } from '../lib/format.ts';

interface CatalogViewProps {
  config: StoreConfig;
  activeManager?: PublicManagerProfile | null;
  products: Product[];
  loading: boolean;
  highlightedIds?: string[];
  billingProfile: BillingProfile | null;
  cartQuantities: Record<string, number>;
  onSelectProduct: (product: Product, quantity?: number) => void;
  onUpdateCartQty: (productId: string, quantity: number) => void;
  onEditBilling: () => void;
  onOpenCart: () => void;
  onOpenCustomerPortal?: () => void;
  catalogOnlyMode?: boolean;
  canShareCatalog?: boolean;
  onSendCatalog?: () => void;
}

function ProductImage({ src, alt }: { src: string; alt: string }) {
  const [failed, setFailed] = useState(false);

  if (failed || !src) {
    return (
      <div className="w-full h-full bg-stone-100 flex flex-col items-center justify-center text-stone-400 p-4 text-center">
        <ShoppingBag className="w-7 h-7 mb-2 stroke-[1.5]" />
        <span className="text-xs font-medium text-stone-500 line-clamp-1">{alt}</span>
      </div>
    );
  }

  return (
    <img
      src={resolveAssetUrl(src)}
      alt={alt}
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
      className="w-full h-full object-cover transition-transform duration-300 group-hover:scale-[1.03]"
    />
  );
}

function formatShortDate(iso: string): string {
  try {
    return new Intl.DateTimeFormat('es-PY', {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}

function normalizeSearchText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

export function CatalogView({
  config,
  activeManager,
  products,
  loading,
  highlightedIds,
  billingProfile,
  cartQuantities,
  onSelectProduct,
  onUpdateCartQty,
  onEditBilling,
  onOpenCart,
  onOpenCustomerPortal,
  catalogOnlyMode = false,
  canShareCatalog = false,
  onSendCatalog,
}: CatalogViewProps) {
  const [selectedCategory, setSelectedCategory] = useState<string>('Todos');
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedProduct, setSelectedProduct] = useState<Product | null>(null);
  const [modalQty, setModalQty] = useState(1);

  const categories = useMemo(() => {
    const unique = Array.from(new Set(products.map((p) => p.category)));
    return ['Todos', ...unique];
  }, [products]);

  const isSearching = searchQuery.trim().length > 0;

  const filteredProducts = useMemo(() => {
    const q = normalizeSearchText(searchQuery.trim());
    return products.filter((product) => {
      if (!product?.id) return false;
      if (highlightedIds && highlightedIds.length > 0 && !highlightedIds.includes(product.id)) {
        return false;
      }
      const matchesCategory =
        selectedCategory === 'Todos' || product.category === selectedCategory;
      const matchesQuery =
        !q ||
        normalizeSearchText(product.name).includes(q) ||
        normalizeSearchText(product.description).includes(q);
      return matchesCategory && matchesQuery;
    });
  }, [products, selectedCategory, searchQuery, highlightedIds]);

  const totalSelectedItems = useMemo(
    () => Object.values(cartQuantities).reduce((sum, q) => sum + q, 0),
    [cartQuantities]
  );

  const totalSelectedCents = useMemo(
    () =>
      products.reduce((sum, p) => {
        const qty = cartQuantities[p.id] || 0;
        return sum + p.priceCents * qty;
      }, 0),
    [products, cartQuantities]
  );

  const displayCompany = activeManager?.companyName || config.storeName;
  const displayWhatsapp = activeManager?.whatsappNumber || config.whatsappNumber;
  const cleanWaDigits = displayWhatsapp.replace(/[^\d]/g, '');
  const directWhatsappHref = `https://wa.me/${cleanWaDigits}?text=${encodeURIComponent(
    `Hola ${displayCompany}, me gustaría recibir atención sobre el catálogo.`
  )}`;

  return (
    <div className={billingProfile && totalSelectedItems > 0 ? 'pb-36 md:pb-24' : 'pb-24 md:pb-12'}>
      {/* Top Real-Time Catalog Search Bar */}
      <section className="max-w-7xl mx-auto px-4 sm:px-6 pt-4 sm:pt-6 pb-3 sm:pb-4">
        <div className="bg-white border border-stone-200 rounded-2xl p-2.5 sm:p-3 flex flex-col sm:flex-row sm:items-center gap-2.5 shadow-2xs">
          <div className="relative flex-1">
            <Search className="w-4 h-4 text-emerald-800 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Buscar productos por nombre o descripción..."
              aria-label="Buscar productos por nombre o descripción"
              className="w-full min-h-[44px] pl-10 pr-10 py-2 text-base sm:text-sm bg-stone-50 border border-stone-200 rounded-xl text-stone-900 placeholder:text-stone-400 focus:outline-none focus:bg-white focus:border-emerald-800 transition-colors"
            />
            {isSearching && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                aria-label="Limpiar búsqueda"
                className="absolute right-1.5 top-1/2 -translate-y-1/2 min-h-[36px] min-w-[36px] flex items-center justify-center text-stone-400 hover:text-stone-700 rounded-lg hover:bg-stone-100"
              >
                <X className="w-4 h-4" />
              </button>
            )}
          </div>
          <div className="flex items-center justify-between sm:justify-end gap-2 px-1.5 sm:px-2 shrink-0">
            <span className="text-xs text-stone-500 font-mono-num whitespace-nowrap">
              {isSearching
                ? `${filteredProducts.length} resultado${filteredProducts.length === 1 ? '' : 's'}`
                : `${products.length} productos`}
            </span>
          </div>
        </div>
      </section>

      {/* Editorial Hero Split - Hidden while actively searching so filtered products appear immediately */}
      {!isSearching && (
        <section className="max-w-7xl mx-auto px-4 sm:px-6 pt-1 sm:pt-3 pb-6 sm:pb-12">
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 lg:gap-8 items-stretch bg-white border border-stone-200 rounded-2xl overflow-hidden">
            <div className="lg:col-span-6 p-5 sm:p-8 md:p-12 flex flex-col justify-between order-2 lg:order-1">
              <div>
                <div className="flex items-center gap-2.5 mb-2.5 sm:mb-3">
                  {(activeManager?.logoUrl || config.logoUrl) && (
                    <img
                      src={resolveAssetUrl(activeManager?.logoUrl || config.logoUrl)}
                      alt={displayCompany}
                      referrerPolicy="no-referrer"
                      onError={(e) => {
                        e.currentTarget.style.display = 'none';
                      }}
                      className="w-7 h-7 object-contain rounded-lg border border-stone-200 bg-stone-50 p-0.5 shrink-0"
                    />
                  )}
                  <p className="text-xs font-medium text-stone-500 tracking-wide">
                    {displayCompany}
                    {activeManager ? ` · Gerente: ${activeManager.managerName}` : ' · Catálogo WhatsApp'}
                    {activeManager?.companyRuc ? ` · RUC ${activeManager.companyRuc}` : ''}
                  </p>
                </div>
                <h1 className="text-2xl sm:text-3xl md:text-5xl font-semibold text-stone-900 tracking-tight leading-[1.1] [text-wrap:balance] mb-3 sm:mb-4">
                  Selecciona tus productos y envía tu pedido por WhatsApp
                </h1>
                <p className="text-sm sm:text-base text-stone-600 leading-relaxed max-w-xl mb-5 sm:mb-6">
                  {config.welcomeMessage} Al elegir tu primer producto registrarás tus datos de facturación para habilitar tu orden.
                </p>
              </div>

              <div className="flex flex-col sm:flex-row sm:flex-wrap items-stretch sm:items-center gap-2.5 sm:gap-3">
                <a
                  href="#catalogo-productos"
                  className="min-h-[44px] inline-flex items-center justify-center px-6 py-3 text-sm font-semibold text-white bg-emerald-900 rounded-xl hover:bg-emerald-800 transition-colors whitespace-nowrap shrink-0"
                >
                  Explorar catálogo
                </a>
                <a
                  href={directWhatsappHref}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="min-h-[44px] inline-flex items-center justify-center gap-2 px-5 py-3 text-sm font-medium text-stone-800 bg-stone-100 rounded-xl hover:bg-stone-200 transition-colors whitespace-nowrap shrink-0"
                >
                  <MessageCircle className="w-4 h-4 text-emerald-800" />
                  Escribir por WhatsApp
                </a>
                {canShareCatalog && !catalogOnlyMode && onSendCatalog && (
                  <button
                    type="button"
                    onClick={onSendCatalog}
                    className="min-h-[44px] inline-flex items-center justify-center gap-2 px-5 py-3 text-sm font-semibold text-emerald-900 bg-emerald-50 border border-emerald-200 rounded-xl hover:bg-emerald-100 transition-colors whitespace-nowrap shrink-0"
                  >
                    <Send className="w-4 h-4" />
                    Enviar catálogo
                  </button>
                )}
              </div>
            </div>

            <div className="lg:col-span-6 h-44 sm:h-72 lg:h-auto lg:min-h-[400px] bg-stone-100 order-1 lg:order-2">
              <img
                src="/src/assets/images/hero_boutique_showcase_1795709294969.jpg"
                alt="Colección curada de objetos y accesorios en mesa de travertino"
                referrerPolicy="no-referrer"
                className="w-full h-full object-cover"
              />
            </div>
          </div>
        </section>
      )}

      {/* Catalog Filter & Grid Section */}
      <section id="catalogo-productos" className="max-w-7xl mx-auto px-4 sm:px-6 pb-8">
        {/* Active Billing Profile Strip OR First-Step Notice */}
        {billingProfile ? (
          <div className="mb-6 bg-white border border-emerald-800/30 rounded-2xl p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2 text-xs text-stone-600">
                <span className="inline-flex items-center gap-1 font-semibold text-emerald-900">
                  <Check className="w-3.5 h-3.5" />
                  Selección habilitada
                </span>
                {billingProfile.clientCode && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="font-mono-num font-semibold text-emerald-900">
                      Cliente {billingProfile.clientCode}
                    </span>
                  </>
                )}
                <span aria-hidden="true">·</span>
                <span className="font-mono-num font-semibold text-stone-900">
                  {billingProfile.orderCode}
                </span>
                <span aria-hidden="true">·</span>
                <span className="font-mono-num">
                  {formatShortDate(billingProfile.billingDate)}
                </span>
              </div>
              <p className="text-sm font-medium text-stone-900">
                {billingProfile.customerName}{' '}
                <span className="text-stone-500 font-normal font-mono-num">
                  · RUC {billingProfile.ruc} · {billingProfile.customerPhone}
                </span>
              </p>
              {totalSelectedItems > 0 ? (
                <div className="mt-2 rounded-xl bg-amber-50 border border-amber-200 px-3 py-2 text-xs text-amber-950 flex items-start gap-2">
                  <MessageCircle className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
                  <p>
                    <strong>Aún falta enviar tu pedido por WhatsApp.</strong> Si ya no vas a seguir seleccionando otros productos, abre el <strong>Carrito</strong> para enviarlo a la empresa.
                  </p>
                </div>
              ) : (
                <p className="text-xs text-stone-500 pt-0.5">
                  Tus datos están listos. Elige tus productos y abre el Carrito al terminar para enviar el pedido por WhatsApp.
                </p>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2 shrink-0">
              {onOpenCustomerPortal && billingProfile.clientCode && (
                <button
                  type="button"
                  onClick={onOpenCustomerPortal}
                  className="min-h-[44px] inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-emerald-900 bg-emerald-50 border border-emerald-200 rounded-xl hover:bg-emerald-100 transition-colors whitespace-nowrap shrink-0"
                >
                  Mis pedidos
                </button>
              )}
              <button
                type="button"
                onClick={onEditBilling}
                className="min-h-[44px] inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-stone-800 bg-stone-100 rounded-xl hover:bg-stone-200 transition-colors whitespace-nowrap shrink-0"
              >
                <Edit3 className="w-3.5 h-3.5" />
                Editar datos
              </button>
              {totalSelectedItems > 0 && (
                <button
                  type="button"
                  onClick={onOpenCart}
                  className="min-h-[44px] inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-emerald-900 rounded-xl hover:bg-emerald-800 transition-colors whitespace-nowrap shrink-0"
                >
                  <ShoppingBag className="w-3.5 h-3.5" />
                  Abrir carrito ({totalSelectedItems})
                </button>
              )}
            </div>
          </div>
        ) : (
          <div className="mb-6 bg-white border border-stone-200 rounded-2xl p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <p className="text-sm font-semibold text-stone-900">
                Paso 1: Selecciona tu primer producto
              </p>
              <p className="text-xs text-stone-600 mt-0.5">
                Al tocar un producto se abrirá la ventana de facturación (Nombre o Razón Social, Teléfono, RUC) con número de cliente único, fecha y código de pedido automático.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              {onOpenCustomerPortal && (
                <button
                  type="button"
                  onClick={onOpenCustomerPortal}
                  className="min-h-[44px] px-4 py-2 text-xs font-medium text-stone-700 bg-stone-100 rounded-xl hover:bg-stone-200 transition-colors whitespace-nowrap shrink-0"
                >
                  Ver mis pedidos
                </button>
              )}
              <button
                type="button"
                onClick={onEditBilling}
                className="min-h-[44px] px-4 py-2 text-xs font-semibold text-emerald-900 bg-emerald-50 rounded-xl hover:bg-emerald-100 transition-colors whitespace-nowrap shrink-0"
              >
                Cargar datos ahora
              </button>
            </div>
          </div>
        )}

        <div className="flex flex-col md:flex-row md:items-end justify-between gap-4 pb-6 border-b border-stone-200">
          <div>
            <h2 className="text-xl sm:text-2xl md:text-3xl font-semibold text-stone-900 tracking-tight">
              {isSearching ? 'Resultados de búsqueda' : 'Catálogo disponible'}
            </h2>
            <p className="text-xs sm:text-sm text-stone-500 mt-1">
              {filteredProducts.length} productos · Selección táctil y envío automático por WhatsApp
            </p>
          </div>
        </div>

        {/* Functional Category Filter Tabs */}
        <div className="flex items-center gap-2 overflow-x-auto py-4">
          {categories.map((cat) => {
            const active = selectedCategory === cat;
            return (
              <button
                key={cat}
                type="button"
                onClick={() => setSelectedCategory(cat)}
                className={`min-h-[40px] px-4 py-2 text-xs font-medium rounded-xl transition-colors whitespace-nowrap shrink-0 ${
                  active
                    ? 'bg-stone-900 text-white'
                    : 'bg-white border border-stone-200 text-stone-700 hover:bg-stone-100'
                }`}
              >
                {cat}
              </button>
            );
          })}
        </div>

        {loading ? (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5 pt-2">
            {[1, 2, 3].map((idx) => (
              <div
                key={idx}
                className="bg-white border border-stone-200 rounded-2xl overflow-hidden animate-pulse"
              >
                <div className="aspect-[4/3] bg-stone-100" />
                <div className="p-5 space-y-3">
                  <div className="h-3 w-24 bg-stone-100 rounded" />
                  <div className="h-5 w-48 bg-stone-100 rounded" />
                  <div className="h-4 w-full bg-stone-100 rounded" />
                </div>
              </div>
            ))}
          </div>
        ) : filteredProducts.length === 0 ? (
          <div className="bg-white border border-stone-200 rounded-2xl p-10 text-center mt-4">
            <p className="text-base font-medium text-stone-900 mb-1">
              No encontramos productos con esa búsqueda
            </p>
            <p className="text-sm text-stone-500 mb-5">
              Prueba otra categoría o limpia el filtro actual.
            </p>
            <button
              type="button"
              onClick={() => {
                setSelectedCategory('Todos');
                setSearchQuery('');
              }}
              className="min-h-[44px] px-5 py-2.5 text-sm font-medium text-white bg-stone-900 rounded-xl hover:bg-stone-800 transition-colors"
            >
              Ver todo el catálogo
            </button>
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5 sm:gap-6 pt-2">
            {filteredProducts.map((product) => {
              const outOfStock = product.stock <= 0;
              const qtyInCart = cartQuantities[product.id] || 0;

              return (
                <article
                  key={product.id}
                  className={`group bg-white border rounded-2xl overflow-hidden flex flex-col transition-all duration-200 hover:-translate-y-0.5 ${
                    qtyInCart > 0 ? 'border-emerald-800/60' : 'border-stone-200'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedProduct(product);
                      setModalQty(1);
                    }}
                    className="aspect-[4/3] w-full bg-stone-100 overflow-hidden text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-800"
                  >
                    <ProductImage src={product.imageUrl} alt={product.name} />
                  </button>

                  <div className="p-4 sm:p-6 flex-1 flex flex-col justify-between gap-3.5 sm:gap-4">
                    <div>
                      <div className="flex items-center justify-between gap-2 text-xs text-stone-500 mb-1.5">
                        <span className="truncate">{product.category}</span>
                        <span className="font-mono-num shrink-0">
                          {outOfStock ? 'Agotado' : `${product.stock} disp.`}
                        </span>
                      </div>

                      <button
                        type="button"
                        onClick={() => {
                          setSelectedProduct(product);
                          setModalQty(1);
                        }}
                        className="text-left block w-full"
                      >
                        <h3 className="text-base sm:text-lg font-semibold text-stone-900 group-hover:text-emerald-900 transition-colors line-clamp-1">
                          {product.name}
                        </h3>
                      </button>

                      <p className="text-sm text-stone-600 mt-1 line-clamp-2 leading-relaxed">
                        {product.description}
                      </p>
                    </div>

                    <div className="pt-3.5 border-t border-stone-100 flex flex-wrap items-center justify-between gap-2.5">
                      <span className="text-base sm:text-lg font-semibold text-stone-900 font-mono-num">
                        {formatMoney(product.priceCents, product.currency)}
                      </span>

                      {qtyInCart > 0 && billingProfile ? (
                        <div className="flex items-center border border-emerald-800/30 bg-emerald-50/40 rounded-xl overflow-hidden shrink-0">
                          <button
                            type="button"
                            onClick={() => onUpdateCartQty(product.id, qtyInCart - 1)}
                            aria-label={`Quitar uno de ${product.name}`}
                            className="min-h-[44px] min-w-[44px] flex items-center justify-center text-stone-800 hover:bg-emerald-100/60"
                          >
                            <Minus className="w-4 h-4" />
                          </button>
                          <span className="px-2 text-sm font-mono-num font-semibold text-emerald-950">
                            {qtyInCart}
                          </span>
                          <button
                            type="button"
                            disabled={qtyInCart >= product.stock}
                            onClick={() => onUpdateCartQty(product.id, qtyInCart + 1)}
                            aria-label={`Agregar uno más de ${product.name}`}
                            className="min-h-[44px] min-w-[44px] flex items-center justify-center text-stone-800 hover:bg-emerald-100/60 disabled:opacity-40"
                          >
                            <Plus className="w-4 h-4" />
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          disabled={outOfStock}
                          onClick={() => onSelectProduct(product, 1)}
                          className="min-h-[44px] inline-flex items-center justify-center gap-1.5 px-5 py-2.5 text-xs font-semibold text-white bg-emerald-900 rounded-xl hover:bg-emerald-800 disabled:opacity-40 disabled:cursor-not-allowed transition-colors whitespace-nowrap shrink-0"
                        >
                          <Plus className="w-4 h-4" />
                          {billingProfile ? 'Seleccionar' : 'Elegir producto'}
                        </button>
                      )}
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        )}

        {/* Inline Order Ready Summary Strip when items are selected */}
        {billingProfile && totalSelectedItems > 0 && (
          <div className="mt-8 bg-stone-900 text-white rounded-2xl p-5 sm:p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div>
              <p className="text-xs text-stone-300 font-mono-num">
                {billingProfile.orderCode} · {billingProfile.customerName}
              </p>
              <p className="text-base sm:text-lg font-semibold mt-0.5 font-mono-num">
                {totalSelectedItems} producto(s) seleccionado(s) ·{' '}
                {formatMoney(totalSelectedCents, config.currency)}
              </p>
              <p className="text-xs text-amber-300 mt-1">
                Aún falta enviar el pedido por WhatsApp · Si ya no vas a seguir eligiendo otros productos, abre el carrito.
              </p>
            </div>
            <button
              type="button"
              onClick={onOpenCart}
              className="min-h-[48px] inline-flex items-center justify-center gap-2 px-6 py-3 text-sm font-semibold text-stone-950 bg-white rounded-xl hover:bg-stone-100 transition-colors whitespace-nowrap shrink-0"
            >
              <ShoppingBag className="w-4 h-4 text-emerald-800" />
              Abrir carrito y enviar por WhatsApp
            </button>
          </div>
        )}
      </section>

      {/* Sticky Floating Cart Reminder Bar */}
      {billingProfile && totalSelectedItems > 0 && !selectedProduct && (
        <div className="fixed bottom-[4.5rem] md:bottom-5 left-3 right-3 md:left-1/2 md:-translate-x-1/2 md:max-w-xl z-30">
          <div className="bg-emerald-950 text-white border border-emerald-800 rounded-2xl px-4 py-3 shadow-xl flex items-center justify-between gap-3">
            <div className="min-w-0">
              <p className="text-xs sm:text-sm font-semibold font-mono-num truncate">
                {totalSelectedItems} prod. · {formatMoney(totalSelectedCents, config.currency)}
              </p>
              <p className="text-[11px] text-amber-200 leading-tight mt-0.5">
                Falta enviar por WhatsApp · Si ya terminaste de elegir, abre el carrito
              </p>
            </div>
            <button
              type="button"
              onClick={onOpenCart}
              className="min-h-[42px] inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-semibold text-emerald-950 bg-white rounded-xl hover:bg-stone-100 transition-colors whitespace-nowrap shrink-0"
            >
              <ShoppingBag className="w-3.5 h-3.5 text-emerald-800" />
              Abrir carrito
            </button>
          </div>
        </div>
      )}

      {/* Product Detail Purchase Modal / Mobile Bottom Sheet */}
      {selectedProduct && (
        <div
          className="fixed inset-0 z-50 bg-stone-950/50 backdrop-blur-xs flex items-end sm:items-center justify-center sm:p-4"
          role="dialog"
          aria-modal="true"
          aria-label={selectedProduct.name}
        >
          <div className="bg-white border border-stone-200 rounded-t-3xl sm:rounded-2xl max-w-3xl w-full max-h-[94dvh] overflow-y-auto grid grid-cols-1 md:grid-cols-2">
            <div className="aspect-[16/10] sm:aspect-[4/3] md:aspect-auto md:h-full bg-stone-100">
              <ProductImage src={selectedProduct.imageUrl} alt={selectedProduct.name} />
            </div>
            <div className="p-4 sm:p-8 pb-[calc(1.25rem+env(safe-area-inset-bottom))] sm:pb-8 flex flex-col justify-between">
              <div>
                <div className="flex items-start justify-between gap-4 mb-3">
                  <div className="text-xs text-stone-500">
                    <span>{selectedProduct.category}</span>
                    {selectedProduct.sku && (
                      <>
                        <span className="mx-1.5" aria-hidden="true">·</span>
                        <span className="font-mono-num">{selectedProduct.sku}</span>
                      </>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => setSelectedProduct(null)}
                    aria-label="Cerrar detalle"
                    className="min-h-[44px] min-w-[44px] flex items-center justify-center text-stone-500 hover:text-stone-900 rounded-xl hover:bg-stone-100 -mt-2 -mr-2"
                  >
                    <X className="w-5 h-5" />
                  </button>
                </div>

                <h3 className="text-xl sm:text-2xl font-semibold text-stone-900 mb-2">
                  {selectedProduct.name}
                </h3>
                <p className="text-xl font-semibold text-emerald-900 font-mono-num mb-4">
                  {formatMoney(selectedProduct.priceCents, selectedProduct.currency)}
                </p>
                <p className="text-sm text-stone-600 leading-relaxed mb-6">
                  {selectedProduct.description}
                </p>
              </div>

              <div className="space-y-4 pt-4 border-t border-stone-200">
                <div className="flex items-center justify-between">
                  <span className="text-sm font-medium text-stone-700">Cantidad</span>
                  <div className="flex items-center border border-stone-200 rounded-xl overflow-hidden">
                    <button
                      type="button"
                      onClick={() => setModalQty((q) => Math.max(1, q - 1))}
                      className="min-h-[44px] min-w-[44px] flex items-center justify-center text-sm font-medium text-stone-700 hover:bg-stone-100"
                    >
                      −
                    </button>
                    <span className="px-4 py-2 text-sm font-mono-num text-stone-900">
                      {modalQty}
                    </span>
                    <button
                      type="button"
                      onClick={() =>
                        setModalQty((q) => Math.min(selectedProduct.stock || 1, q + 1))
                      }
                      className="min-h-[44px] min-w-[44px] flex items-center justify-center text-sm font-medium text-stone-700 hover:bg-stone-100"
                    >
                      +
                    </button>
                  </div>
                </div>

                <button
                  type="button"
                  disabled={selectedProduct.stock <= 0}
                  onClick={() => {
                    onSelectProduct(selectedProduct, modalQty);
                    setSelectedProduct(null);
                  }}
                  className="w-full min-h-[48px] px-4 py-3 text-sm font-semibold text-white bg-emerald-900 rounded-xl hover:bg-emerald-800 disabled:opacity-40 transition-colors"
                >
                  {billingProfile
                    ? 'Agregar al pedido'
                    : 'Cargar datos de facturación y agregar'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
