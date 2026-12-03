// ============================================================
// Seasonal Light — external Sowel recipe
//
// Between two dates (both included), and only then:
//   1. whoever switched the light on, it goes off after `maxOn`;
//   2. at `arrivalTime`, it goes on when a stay arrives that day — or, with
//      `everyEvening`, when the property is occupied.
//
//   3. with `presence`, it pauses when nobody has been seen for `absence`, and
//      comes back with them — inside the same `maxOn` window. Switched off by
//      hand, it stays off.
//
// One idempotent `tick()`, run on every state change and every minute. The
// deadline lives in the instance state: neither a repeated ON nor a restart
// pushes it back, and an OFF that failed is sent again a minute later because
// the deadline is only dropped once the light reads off.
// ============================================================

interface EquipmentDetails {
  name: string;
  type: string;
  dataBindings: { alias: string; category?: string; value?: unknown }[];
  orderBindings: { alias: string; category?: string; enumValues?: string[] }[];
}

export interface RecipeContext {
  eventBus: {
    onType(type: string, handler: (event: Record<string, unknown>) => void): () => void;
  };
  equipmentManager: { getByIdWithDetails(id: string): EquipmentDetails | null | undefined };
  zoneManager: { getById(id: string): unknown };
  state: {
    get(key: string): unknown;
    set(key: string, value: unknown): void;
    delete(key: string): void;
  };
  log: (message: string, level?: "info" | "warn" | "error") => void;
  helpers: {
    parseDuration(value: unknown): number;
    formatDuration(ms: number): string;
  };
  dispatchOrder(
    equipmentId: string,
    alias: string,
    value: unknown,
  ): Promise<{ success?: boolean; error?: string } | void>;
}

interface RecipeSlotDef {
  id: string;
  name: string;
  description: string;
  type: "zone" | "equipment" | "duration" | "time" | "text" | "boolean";
  required: boolean;
  defaultValue?: unknown;
  constraints?: { equipmentType?: string | string[]; crossZone?: boolean; includeDescendants?: boolean };
}

const LIGHT_TYPES = ["light_onoff", "light_dimmable", "light_color", "switch"];
const DEFAULT_MAX_ON = "3h";
const DEFAULT_ARRIVAL_TIME = "18:00";
const DEFAULT_ABSENCE = "20m";
const TICK_MS = 60_000;
/** After an order, nothing is decided until the plug had this long to report. */
const SETTLE_MS = 10_000;
/** How late the arrival lighting may still happen (Sowel was down at the hour). */
const CATCH_UP_MIN = 30;

// ------------------------------------------------------------
// Pure helpers
// ------------------------------------------------------------

const pad = (n: number): string => String(n).padStart(2, "0");

/** Local calendar day, "YYYY-MM-DD" — sorts as text. */
export function localDay(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function isDay(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T12:00:00`);
  return !Number.isNaN(date.getTime()) && localDay(date) === value;
}

const isTime = (value: unknown): value is string =>
  typeof value === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);

const clock = (date: Date): string => `${pad(date.getHours())}:${pad(date.getMinutes())}`;

/** true / false / null when the light has never reported. */
export function readOn(equipment: EquipmentDetails | null | undefined): boolean | null {
  const binding =
    equipment?.dataBindings.find((b) => b.category === "light_state") ??
    equipment?.dataBindings.find((b) => b.alias === "state");
  const value = binding?.value;
  if (value === true || value === 1) return true;
  if (value === false || value === 0) return false;
  if (typeof value === "string" && /^on$/i.test(value)) return true;
  if (typeof value === "string" && /^off$/i.test(value)) return false;
  return null;
}

/** true / false / null when the sensor has never reported. */
export function readPresence(sensor: EquipmentDetails | null | undefined): boolean | null {
  const value = presenceBinding(sensor)?.value;
  if (value === true || value === 1) return true;
  if (value === false || value === 0) return false;
  return null;
}

function presenceBinding(sensor: EquipmentDetails | null | undefined) {
  return (
    sensor?.dataBindings.find((b) => b.category === "motion") ??
    sensor?.dataBindings.find((b) => b.alias === "occupancy")
  );
}

function toggleOrder(equipment: EquipmentDetails | null | undefined) {
  return (
    equipment?.orderBindings.find((b) => b.category === "light_toggle" || b.category === "toggle_power") ??
    equipment?.orderBindings.find((b) => b.alias === "state")
  );
}

// ------------------------------------------------------------
// Recipe
// ------------------------------------------------------------

export function createRecipe() {
  const slots: RecipeSlotDef[] = [
    { id: "zone", name: "Zone", description: "Zone of the light", type: "zone", required: true },
    {
      id: "light",
      name: "Light",
      description: "The seasonal light or the plug feeding it",
      type: "equipment",
      required: true,
      constraints: { equipmentType: LIGHT_TYPES, includeDescendants: true },
    },
    {
      id: "maxOn",
      name: "Longest time on",
      description: "Switched off after this long, whoever switched it on",
      type: "duration",
      required: true,
      defaultValue: DEFAULT_MAX_ON,
    },
    {
      id: "stays",
      name: "Stays",
      description: "guestFlow « stays » equipment: on at the time below when a stay arrives that day",
      type: "equipment",
      required: false,
      constraints: { equipmentType: "sensor", crossZone: true },
    },
    {
      id: "arrivalTime",
      name: "Arrival evening, on at",
      description: "Time the light goes on the day a stay arrives",
      type: "time",
      required: false,
      defaultValue: DEFAULT_ARRIVAL_TIME,
    },
    {
      id: "everyEvening",
      name: "Every evening of the stay",
      description: "Also on at that time every evening the property is occupied",
      type: "boolean",
      required: false,
      defaultValue: false,
    },
    {
      id: "presence",
      name: "Presence sensor",
      description: "Off when nobody is there any more, on again when they come back within the longest time on",
      type: "equipment",
      required: false,
      constraints: { equipmentType: "sensor", crossZone: true },
    },
    {
      id: "absence",
      name: "Absence delay",
      description: "How long without presence before it is switched off",
      type: "duration",
      required: false,
      defaultValue: DEFAULT_ABSENCE,
    },
    {
      id: "seasonStart",
      name: "First day",
      description: "First day of the season, YYYY-MM-DD",
      type: "text",
      required: true,
    },
    {
      id: "seasonEnd",
      name: "Last day",
      description: "Last day of the season (included), YYYY-MM-DD",
      type: "text",
      required: true,
    },
  ];

  return {
    id: "seasonal-light",
    name: "Seasonal light",
    description:
      "A seasonal light: never on longer than a set time, on by itself the evening guests arrive, inert outside its season.",
    slots,
    i18n: {
      fr: {
        name: "Illumination saisonnière",
        description:
          "Sapin, guirlande : jamais allumée plus longtemps que prévu, allumée le soir d'une arrivée, inerte hors saison.",
        slots: {
          zone: { name: "Zone", description: "Zone de la lumière" },
          light: { name: "Lumière", description: "L'illumination, ou la prise qui l'alimente" },
          maxOn: { name: "Durée maximale", description: "Éteinte au bout de ce délai, qui que ce soit qui l'allume" },
          stays: { name: "Séjours", description: "Équipement « Séjours » de guestFlow, pour l'allumage le soir d'une arrivée" },
          arrivalTime: { name: "Heure d'allumage", description: "Heure d'allumage le jour d'une arrivée" },
          everyEvening: { name: "Chaque soir du séjour", description: "Allumée aussi à cette heure chaque soir où le logement est occupé" },
          presence: { name: "Détecteur de présence", description: "Éteinte quand il n'y a plus personne, rallumée au retour pendant la durée maximale" },
          absence: { name: "Délai d'absence", description: "Durée sans présence avant l'extinction" },
          seasonStart: { name: "Premier jour", description: "Premier jour de la saison (AAAA-MM-JJ)" },
          seasonEnd: { name: "Dernier jour", description: "Dernier jour de la saison, compris (AAAA-MM-JJ)" },
        },
      },
    },

    validate(params: Record<string, unknown>, ctx: RecipeContext): void {
      if (typeof params.zone !== "string" || !ctx.zoneManager.getById(params.zone)) {
        throw new Error("Zone not found");
      }
      const light = ctx.equipmentManager.getByIdWithDetails(String(params.light ?? ""));
      if (!light) throw new Error("Light not found");
      if (!toggleOrder(light) || !LIGHT_TYPES.includes(light.type)) {
        throw new Error(`"${light.name}" cannot be switched on and off`);
      }
      if (!light.dataBindings.some((b) => b.category === "light_state" || b.alias === "state")) {
        throw new Error(`"${light.name}" does not report its state`);
      }
      const maxOn = ctx.helpers.parseDuration(params.maxOn || DEFAULT_MAX_ON);
      if (!(maxOn > 0)) throw new Error("Longest time on must be greater than zero");
      if (params.stays) {
        const stays = ctx.equipmentManager.getByIdWithDetails(String(params.stays));
        if (!stays) throw new Error("Stays equipment not found");
        if (!stays.dataBindings.some((b) => b.alias === "arrival")) {
          throw new Error(`"${stays.name}" has no "arrival" data`);
        }
        if (params.everyEvening === true && !stays.dataBindings.some((b) => b.alias === "occupied")) {
          throw new Error(`"${stays.name}" has no "occupied" data`);
        }
      }
      if (params.presence) {
        const sensor = ctx.equipmentManager.getByIdWithDetails(String(params.presence));
        if (!sensor) throw new Error("Presence sensor not found");
        if (!presenceBinding(sensor)) throw new Error(`"${sensor.name}" does not report presence`);
        if (!(ctx.helpers.parseDuration(params.absence || DEFAULT_ABSENCE) > 0)) {
          throw new Error("Absence delay must be greater than zero");
        }
      }
      if (params.arrivalTime && !isTime(params.arrivalTime)) throw new Error("Arrival time must be HH:MM");
      if (!isDay(params.seasonStart) || !isDay(params.seasonEnd)) {
        throw new Error("First and last day must be dates, YYYY-MM-DD");
      }
      if (params.seasonStart > params.seasonEnd) throw new Error("The last day is before the first day");
    },

    createInstance(params: Record<string, unknown>, ctx: RecipeContext): { stop(): void } {
      const lightId = String(params.light);
      const staysId = params.stays ? String(params.stays) : null;
      const maxOnMs = ctx.helpers.parseDuration(params.maxOn || DEFAULT_MAX_ON);
      const arrivalTime = isTime(params.arrivalTime) ? params.arrivalTime : DEFAULT_ARRIVAL_TIME;
      const sensorId = params.presence ? String(params.presence) : null;
      const absenceMs = ctx.helpers.parseDuration(params.absence || DEFAULT_ABSENCE);
      const everyEvening = params.everyEvening === true;
      const seasonStart = String(params.seasonStart);
      const seasonEnd = String(params.seasonEnd);

      let stopped = false;
      let sending = false;
      let lastOrder: { on: boolean | null; at: number } = { on: null, at: 0 };
      let missed = false; // something changed while an order was in flight
      let offTimer: ReturnType<typeof setTimeout> | null = null;

      const details = () => ctx.equipmentManager.getByIdWithDetails(lightId);

      async function send(on: boolean): Promise<boolean> {
        const order = toggleOrder(details());
        const label = on ? "Allumage" : "Extinction";
        if (!order) {
          ctx.log(`${label} impossible — aucun ordre marche/arrêt`, "error");
          return false;
        }
        const target = on ? "on" : "off";
        const value = order.enumValues?.find((v) => v.toLowerCase() === target) ?? target.toUpperCase();
        const since = Date.now() - lastOrder.at;
        if (lastOrder.on === on && since < TICK_MS) return false; // same order again: once a minute, the poll retries
        lastOrder = { on, at: Date.now() };
        sending = true;
        ctx.state.set("settleUntil", new Date(Date.now() + SETTLE_MS).toISOString());
        try {
          const res = await ctx.dispatchOrder(lightId, order.alias, value);
          if (res && res.success === false) throw new Error(res.error ?? "échec");
          clearTimer();
          if (!stopped) offTimer = setTimeout(run, SETTLE_MS);
          return true;
        } catch (err) {
          ctx.log(`${label} en échec — ${err instanceof Error ? err.message : String(err)}`, "warn");
          return false;
        } finally {
          sending = false;
          if (missed) {
            missed = false;
            queueMicrotask(run);
          }
        }
      }

      function clearTimer(): void {
        if (offTimer) clearTimeout(offTimer);
        offTimer = null;
      }

      /** The running deadline; armed afresh when the light just came on. */
      function deadline(now: number): number {
        const stored = Date.parse(String(ctx.state.get("timerExpiresAt") ?? ""));
        // A stored deadline can only be shortened: lowering `maxOn` applies at once.
        const expires = Number.isNaN(stored) ? now + maxOnMs : Math.min(stored, now + maxOnMs);
        if (expires !== stored) ctx.state.set("timerExpiresAt", new Date(expires).toISOString());
        if (Number.isNaN(stored)) ctx.log(`Allumée — extinction à ${clock(new Date(expires))}`);
        return expires;
      }

      const stamp = (key: string): number => Date.parse(String(ctx.state.get(key) ?? ""));

      function forgetPause(): void {
        for (const key of ["pausedAt", "relitSeen", "absentSince"]) ctx.state.delete(key);
      }

      /** Ms left before nobody has been seen for `absence`; Infinity when somebody is there. */
      function absenceLeft(now: number): number {
        if (!sensorId || readPresence(ctx.equipmentManager.getByIdWithDetails(sensorId)) !== false) {
          ctx.state.delete("absentSince");
          return Infinity;
        }
        let since = stamp("absentSince");
        if (Number.isNaN(since)) {
          since = now;
          ctx.state.set("absentSince", new Date(now).toISOString());
        }
        return since + absenceMs - now;
      }

      /** Off because nobody was there: true while the window is still open. */
      function waitForReturn(now: number): boolean {
        if (!sensorId || Number.isNaN(stamp("pausedAt"))) return false;
        if (ctx.state.get("relitSeen") === true) return false; // relit, then off by hand
        const remaining = stamp("timerExpiresAt") - now;
        if (!(remaining > 0)) return false;
        clearTimer();
        offTimer = setTimeout(run, remaining);
        ctx.state.set("summary", `Personne — éteinte, rallumée au retour jusqu'à ${clock(new Date(now + remaining))}`);
        if (readPresence(ctx.equipmentManager.getByIdWithDetails(sensorId)) !== true) return true;
        ctx.state.set("relighting", true);
        void send(true).then((ok) => {
          if (ok) ctx.log("Présence revenue — rallumée");
          else ctx.state.delete("relighting");
        });
        return true;
      }

      /** Is this a guest evening, at the hour or within the catch-up after it? */
      function eveningDue(now: Date): boolean {
        if (!staysId || ctx.state.get("arrivalDoneOn") === localDay(now)) return false;
        const [h, m] = arrivalTime.split(":").map(Number);
        const late = now.getHours() * 60 + now.getMinutes() - (h * 60 + m);
        if (late < 0 || late >= CATCH_UP_MIN) return false;
        const data = ctx.equipmentManager.getByIdWithDetails(staysId)?.dataBindings;
        if (everyEvening && data?.find((b) => b.alias === "occupied")?.value === true) return true;
        const raw = data?.find((b) => b.alias === "arrival")?.value;
        if (typeof raw !== "string" || !raw) return false;
        const arrival = new Date(raw);
        return !Number.isNaN(arrival.getTime()) && localDay(arrival) === localDay(now);
      }

      async function tick(): Promise<void> {
        if (stopped) return;
        if (sending) {
          missed = true;
          return;
        }
        const now = new Date();
        const today = localDay(now);
        const on = readOn(details());

        const settling = stamp("settleUntil") - now.getTime();
        if (settling > 0) {
          if (on === true && ctx.state.get("relighting") === true) ctx.state.set("relitSeen", true);
          clearTimer();
          offTimer = setTimeout(run, settling);
          return;
        }
        ctx.state.delete("settleUntil");
        ctx.state.delete("relighting");

        if (today < seasonStart || today > seasonEnd) {
          clearTimer();
          ctx.state.delete("timerExpiresAt");
          forgetPause();
          ctx.state.set("summary", today < seasonStart ? "Saison pas encore commencée" : "Saison terminée");
          // Once, and only for a season this instance has lived through.
          if (today > seasonEnd && ctx.state.get("inSeason") === true) {
            if (on === true && !(await send(false))) return;
            ctx.state.set("inSeason", false);
            ctx.log("Fin de saison — la recette n'agit plus");
          }
          return;
        }
        ctx.state.set("inSeason", true);

        if (eveningDue(now)) {
          if (on !== true) {
            // the evening opens its own window, counted from the order
            ctx.state.set("timerExpiresAt", new Date(now.getTime() + maxOnMs).toISOString());
            forgetPause();
          }
          if (on === true || (await send(true))) {
            ctx.state.set("arrivalDoneOn", today);
            ctx.log(on === true ? "Soir de séjour — déjà allumée" : "Soir de séjour — allumée");
          }
          if (on !== true) return; // the state change brings us back
        }

        if (on === true) {
          ctx.state.delete("pausedAt");
          ctx.state.delete("relitSeen");
          const expires = deadline(now.getTime());
          const remaining = expires - now.getTime();
          ctx.state.set("summary", `Allumée — extinction à ${clock(new Date(expires))}`);
          clearTimer();
          const away = absenceLeft(now.getTime());
          if (remaining > 0 && away > 0) {
            offTimer = setTimeout(run, Math.min(remaining, away));
          } else if (remaining > 0) {
            ctx.state.set("pausedAt", now.toISOString());
            if (await send(false)) {
              ctx.state.delete("absentSince");
              ctx.log(`Personne depuis ${ctx.helpers.formatDuration(absenceMs)} — éteinte`);
            }
          } else if (await send(false)) {
            ctx.log(`Allumée depuis ${ctx.helpers.formatDuration(maxOnMs)} — éteinte`);
          }
        } else if (on === false) {
          if (waitForReturn(now.getTime())) return; // no await: a stale reading must not reach the lines below
          forgetPause();
          clearTimer();
          ctx.state.delete("timerExpiresAt");
          ctx.state.set("summary", "Éteinte");
        }
      }

      function run(): void {
        tick().catch((err: unknown) => {
          ctx.log(`Erreur : ${err instanceof Error ? err.message : String(err)}`, "error");
        });
      }

      const unsub = ctx.eventBus.onType("equipment.data.changed", (event) => {
        if (event.equipmentId === lightId || (sensorId && event.equipmentId === sensorId)) run();
      });
      const poll = setInterval(run, TICK_MS);
      ctx.log(`Recette démarrée — du ${seasonStart} au ${seasonEnd}, ${ctx.helpers.formatDuration(maxOnMs)} au plus`);
      run();

      return {
        stop() {
          stopped = true;
          clearInterval(poll);
          clearTimer(); // the deadline stays in state: a restart resumes it
          unsub();
        },
      };
    },
  };
}
