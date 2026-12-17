export interface StockCatalogueProduct {
  id: string;
  name: string;
  sku: string;
  barcode: string;
  brand?: string;
  category?: string;
  price: number;
  reorderLevel?: number;
  active?: boolean;
  isService?: boolean;
}

export interface StockCatalogueRow {
  id: string;
  name: string;
  sku: string;
  barcode: string;
  brand: string;
  category: string;
  sellingPrice: number;
  stock: number | null;
  status: 'in-stock' | 'low-stock' | 'out-of-stock' | 'unavailable';
}

/** Build a customer-safe, selected-branch catalogue. Purchase cost is never included. */
export function buildStockCatalogueRows(
  products: readonly StockCatalogueProduct[],
  getStock: (product: StockCatalogueProduct) => number | null,
): StockCatalogueRow[] {
  return products
    .filter(product => product.active !== false && !product.isService)
    .map(product => {
      const rawStock = getStock(product);
      const stock = rawStock === null || !Number.isFinite(Number(rawStock))
        ? null
        : Math.max(0, Number(rawStock));
      const reorderLevel = Math.max(0, Number(product.reorderLevel) || 0);
      const status: StockCatalogueRow['status'] = stock === null
        ? 'unavailable'
        : stock <= 0
          ? 'out-of-stock'
          : stock <= reorderLevel
            ? 'low-stock'
            : 'in-stock';
      return {
        id: product.id,
        name: product.name,
        sku: product.sku || '',
        barcode: product.barcode || '',
        brand: product.brand || '',
        category: product.category || 'Uncategorised',
        sellingPrice: Math.max(0, Number(product.price) || 0),
        stock,
        status,
      };
    })
    .sort((a, b) => a.category.localeCompare(b.category) || a.name.localeCompare(b.name) || a.sku.localeCompare(b.sku));
}
