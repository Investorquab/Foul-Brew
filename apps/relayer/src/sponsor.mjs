// Who the house sponsor may fund. A throwaway key can be topped up again after a cooling-off
// period (a game uses some of the grant for fees and a storage deposit), the whole house has a
// daily cap, and one network address has its own cap: high enough for a group of friends behind
// one router, low enough that one machine cannot empty the sponsor.
import { Refused } from "./relay.mjs";

export const SPONSOR_RULES = { perAddrMs: 6 * 3600 * 1000, perDay: 300, perIpDay: 12 };

export function makeSponsorBook(state = {}, rules = SPONSOR_RULES) {
  const book = { addrs: state.addrs ?? {}, days: state.days ?? {}, ips: state.ips ?? {} };
  return {
    state: book,
    // Throws Refused, or records the grant and returns nothing.
    take(addr, ip, now = Date.now()) {
      const last = book.addrs[addr] ?? 0;
      if (now - last < rules.perAddrMs) {
        const h = Math.ceil((rules.perAddrMs - (now - last)) / 3600000);
        throw new Refused(`this throwaway key was funded recently; try again in about ${h} h, or play with Adena`);
      }
      const day = new Date(now).toISOString().slice(0, 10);
      if ((book.days[day] ?? 0) >= rules.perDay) throw new Refused("today's no-wallet seats are used up; try Adena");
      const ipKey = `${day}/${ip}`;
      if ((book.ips[ipKey] ?? 0) >= rules.perIpDay) throw new Refused("too many throwaway keys from this network today; try Adena");
      book.addrs[addr] = now;
      book.days[day] = (book.days[day] ?? 0) + 1;
      book.ips[ipKey] = (book.ips[ipKey] ?? 0) + 1;
      for (const k of Object.keys(book.ips)) if (!k.startsWith(day)) delete book.ips[k];
    },
  };
}
