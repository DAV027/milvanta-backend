/*
 * Shared secondary-page catalog navigation.
 * Keep links hidden until the public API confirms their category has active items.
 * This is a display convenience; the backend remains the inventory authority.
 */
(() => {
  async function syncCatalogNavigation() {
    const links = Array.from(document.querySelectorAll('[data-category-nav]'));
    const api = String(window.MILVANTA_API_URL || '').replace(/\/$/, '');
    if (!api || !links.length) return;

    try {
      const response = await fetch(api + '/api/v1/products', { credentials: 'omit' });
      if (!response.ok) return;
      const payload = await response.json();
      if (!Array.isArray(payload.products)) return;
      const activeCategories = new Set(payload.products.map(p => p.category).filter(Boolean));

      for (const link of links) {
        const category = link.dataset.categoryNav || 'All';
        link.hidden = category !== 'All' && !activeCategories.has(category);
      }
    } catch {
      // Leave unverified links hidden when the catalog cannot be loaded.
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', syncCatalogNavigation);
  } else {
    void syncCatalogNavigation();
  }
})();
