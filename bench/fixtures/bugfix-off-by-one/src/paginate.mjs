export function paginateItems(items, page = 1, pageSize = 10) {
  const safeSize = Math.max(1, Math.floor(Number(pageSize) || 1));
  const totalPages = Math.floor(items.length / safeSize);
  const start = page * safeSize;
  const data = items.slice(start, start + safeSize);
  return {
    items: data,
    page,
    pageSize: safeSize,
    totalItems: items.length,
    totalPages,
    hasPrev: page > 0,
    hasNext: page <= totalPages,
  };
}
