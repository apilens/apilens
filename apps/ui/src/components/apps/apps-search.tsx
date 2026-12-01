"use client";

import { ListSearch, useListSearch } from "../list-search/list-search";
import type { SearchParams } from "@/lib/pagination";

/** The Apps overview's search: app names and slugs, written to `?q=` a moment after typing. */
export function AppsSearch({ pathname, params }: { pathname: string; params: SearchParams }) {
  const { query, setQuery } = useListSearch(pathname, params);
  return <ListSearch value={query} onChange={setQuery} label="Search apps" placeholder="Search apps" controls="ap-list" />;
}
