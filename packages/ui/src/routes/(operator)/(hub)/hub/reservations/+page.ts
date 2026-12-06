import { getReservationSettings, listReservations } from "$lib/services/domainApi.js";

const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

export async function load({ url, depends }: { url: URL; depends: (key: string) => void }) {
  depends("app:reservations");
  const raw = url.searchParams.get("date") ?? "";
  const date = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : today();
  const [settings, list] = await Promise.all([getReservationSettings(), listReservations(date)]);
  return { date, settings, list };
}
