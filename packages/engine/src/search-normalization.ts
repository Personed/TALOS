import { sql } from "@talos/db";

/** Lower case without accents: the same in TypeScript and in SQL (`normalSql`), so `ilike` needs no extension. */
// Upper case too: `lower` leaves accented capitals alone under the C locale.
const ACCENTED = "áàâãäåéèêëíìîïóòôõöúùûüçñÁÀÂÃÄÅÉÈÊËÍÌÎÏÓÒÔÕÖÚÙÛÜÇÑ";
const PLAIN = "aaaaaaeeeeiiiiooooouuuucnaaaaaaeeeeiiiiooooouuuucn";
export const normalOf = (v: string) => v.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");
export const normalSql = (column: ReturnType<typeof sql>) => sql`translate(lower(${column}), ${ACCENTED}, ${PLAIN})`;
