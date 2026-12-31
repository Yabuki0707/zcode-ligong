export const files = {
  "src/paginate.mjs": `export function paginateItems(items, page = 1, pageSize = 10) {
  const safeSize = Math.max(1, Math.floor(Number(pageSize) || 1));
  const totalItems = items.length;
  const totalPages = totalItems === 0 ? 0 : Math.ceil(totalItems / safeSize);
  const rawPage = Math.floor(Number(page) || 1);
  const safePage = totalPages === 0 ? 1 : Math.min(Math.max(1, rawPage), totalPages);
  const start = totalPages === 0 ? 0 : (safePage - 1) * safeSize;
  const data = totalPages === 0 ? [] : items.slice(start, start + safeSize);
  return {
    items: data,
    page: safePage,
    pageSize: safeSize,
    totalItems,
    totalPages,
    hasPrev: totalPages > 0 && safePage > 1,
    hasNext: totalPages > 0 && safePage < totalPages,
  };
}
`,
};
