// Fonction Supabase « zendesk-verif » : LECTURE SEULE, ne modifie rien dans Zendesk.
// - Corps vide {}                       → test de connexion : obtient un jeton OAuth et renvoie le compte utilisé
// - { tickets: ["123", ...] }           → état de chaque ticket dans Zendesk (statut, assigné, groupe)
// - { agents: ["Prénom Nom", ...] }     → retrouve chaque consultant parmi les agents Zendesk (par nom), avec ses groupes
// - + { verifier: [{ ticket, agent }] } → dit pour chaque paire si l'affectation sera acceptée par Zendesk
// - { groupe: "360003100139" }          → liste des membres du groupe (nom exact, e-mail, actif)
// - { action: "challenge" }            → tickets challenge sans agent (ancienne fonction zendesk-challenge)
// - { action: "pris", jours?, depuis? } → tickets pris par les consultants (ancienne fonction zendesk-pris)
// - { action: "orgs", noms? | groupe? | recherche? | complet? } → groupes clients des organisations (ancienne zendesk-orgs)
//
// Secrets à créer dans Supabase (Edge Functions > Secrets) :
//   ZENDESK_SUBDOMAIN      (la partie xxx de xxx.zendesk.com)
//   ZENDESK_CLIENT_ID      (identifiant du client OAuth, confidentiel)
//   ZENDESK_CLIENT_SECRET  (secret du client OAuth)
// SUPABASE_URL, SUPABASE_ANON_KEY et SUPABASE_SERVICE_ROLE_KEY sont fournis automatiquement par Supabase.

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cle-admin",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function reply(body: unknown, status = 200) {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" },
  });
}

// Seuls peuvent appeler la fonction :
// - un utilisateur connecté au programme (sa session Supabase est vérifiée) ;
// - un test depuis le tableau de bord, avec l'en-tête « x-cle-admin » = clé secrète du projet (sb_secret_… ou service_role).
async function allowed(req: Request): Promise<boolean> {
  const url = Deno.env.get("SUPABASE_URL");
  const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  if (token) {
    const r = await fetch(url + "/auth/v1/user", {
      headers: { Authorization: "Bearer " + token, apikey: Deno.env.get("SUPABASE_ANON_KEY") || "" },
    });
    if (r.ok) {
      // Compte connecté : il doit aussi être membre de l'application (table members, fonction is_member)
      const m = await fetch(url + "/rest/v1/rpc/is_member", {
        method: "POST",
        headers: { Authorization: "Bearer " + token, apikey: Deno.env.get("SUPABASE_ANON_KEY") || "", "Content-Type": "application/json" },
        body: "{}",
      });
      if (m.ok && (await m.json().catch(() => false)) === true) return true;
    }
  }
  // Clé secrète : seule une clé d'administration peut lister les comptes
  const key = (req.headers.get("x-cle-admin") || "").trim();
  if (!key) return false;
  const h: Record<string, string> = { apikey: key };
  if (key.startsWith("eyJ")) h.Authorization = "Bearer " + key; // ancienne clé service_role (JWT)
  const a = await fetch(url + "/auth/v1/admin/users?per_page=1", { headers: h });
  return a.ok;
}

// Zendesk limite le nombre de requêtes par minute : en cas de refus (429), on attend puis on réessaie (3 fois au plus)
async function zfetch(url: string, init: RequestInit): Promise<Response> {
  for (let i = 0; ; i++) {
    const r = await fetch(url, init);
    if (r.status !== 429 || i >= 3) return r;
    const wait = Math.min(Number(r.headers.get("Retry-After")) || 2 * (i + 1), 30);
    await new Promise((res) => setTimeout(res, wait * 1000));
  }
}

// Jeton OAuth « client credentials » : valable 30 minutes, gardé en mémoire tant que l'instance vit
let cached: { token: string; until: number } | null = null;
async function zendeskToken(base: string): Promise<string> {
  if (cached && Date.now() < cached.until) return cached.token;
  const r = await fetch(base + "/oauth/tokens", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      grant_type: "client_credentials",
      client_id: Deno.env.get("ZENDESK_CLIENT_ID"),
      client_secret: Deno.env.get("ZENDESK_CLIENT_SECRET"),
      scope: "tickets:read users:read groups:read",
    }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) {
    throw new Error("Jeton OAuth refusé par Zendesk (" + r.status + ") : " + (j.error_description || j.error || JSON.stringify(j)));
  }
  const life = (j.expires_in || 1800) * 1000;
  cached = { token: j.access_token, until: Date.now() + life - 60_000 };
  return cached.token;
}

async function zget(base: string, path: string) {
  const r = await zfetch(base + path, { headers: { Authorization: "Bearer " + (await zendeskToken(base)) } });
  if (r.status === 401) cached = null; // jeton expiré : le prochain appel en redemande un
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error("Zendesk " + r.status + " sur " + path + " : " + JSON.stringify(j));
  return j;
}

const norm = (s: string) =>
  String(s || "").trim().toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/\s+/g, " ");

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return reply({ erreur: "Méthode non autorisée" }, 405);
  if (!(await allowed(req))) return reply({ erreur: "Non connecté" }, 401);

  const sub = Deno.env.get("ZENDESK_SUBDOMAIN");
  if (!sub || !Deno.env.get("ZENDESK_CLIENT_ID") || !Deno.env.get("ZENDESK_CLIENT_SECRET")) {
    return reply({ erreur: "Secrets Zendesk manquants (ZENDESK_SUBDOMAIN, ZENDESK_CLIENT_ID, ZENDESK_CLIENT_SECRET)" }, 500);
  }
  const base = "https://" + sub.replace(/\.zendesk\.com.*$/i, "") + ".zendesk.com";
  const body = await req.json().catch(() => ({}));
  if (body.action === "challenge") return await actionChallenge(base, body);
  if (body.action === "pris") return await actionPris(base, body);
  if (body.action === "orgs") return await actionOrgs(base, body);
  const out: Record<string, unknown> = {};

  try {
    // Test de connexion : compte Zendesk au nom duquel la fonction agit
    const me = (await zget(base, "/api/v2/users/me.json")).user;
    out.connexion = { ok: true, compte: me?.name, role: me?.role };

    // Tickets : par paquets de 100 (limite de show_many)
    if (Array.isArray(body.tickets) && body.tickets.length) {
      const raw = body.tickets.map((x: unknown) => String(x).trim());
      const ids = raw.filter((x: string) => /^\d+$/.test(x));
      const found: Record<string, any> = {};
      for (let i = 0; i < ids.length; i += 100) {
        const part = ids.slice(i, i + 100);
        const j = await zget(base, "/api/v2/tickets/show_many.json?ids=" + part.join(","));
        for (const t of j.tickets || []) found[String(t.id)] = t;
      }
      out.tickets = raw.map((id: string) => {
        if (!/^\d+$/.test(id)) return { id, ok: false, raison: "pas un numéro de ticket Zendesk" };
        const t = found[id];
        if (!t) return { id, ok: false, raison: "introuvable dans Zendesk" };
        return {
          id, ok: t.status !== "closed", statut: t.status,
          raison: t.status === "closed" ? "ticket fermé, ne pourra pas être réaffecté" : undefined,
          assigne_id: t.assignee_id, groupe_id: t.group_id, sujet: t.subject,
        };
      });
    }

    // Consultants : comparaison par nom avec les agents et administrateurs Zendesk
    if (Array.isArray(body.agents) && body.agents.length) {
      const agents: any[] = [];
      let next: string | null = "/api/v2/users.json?role[]=agent&role[]=admin&page[size]=100";
      while (next) {
        const j = await zget(base, next);
        agents.push(...(j.users || []));
        next = j.meta?.has_more && j.links?.next ? j.links.next.replace(base, "") : null;
      }
      const byName: Record<string, any[]> = {};
      for (const a of agents) if (a.active !== false) (byName[norm(a.name)] ||= []).push(a);
      const list = body.agents.map((n: string) => {
        const m = byName[norm(n)] || [];
        if (m.length === 1) return { nom: n, ok: true, zendesk_id: m[0].id, email: m[0].email } as any;
        return { nom: n, ok: false, raison: m.length ? "plusieurs agents portent ce nom" : "aucun agent Zendesk à ce nom" } as any;
      });
      // Groupes de chaque agent retrouvé : Zendesk refuse d'assigner un ticket hors des groupes de l'agent
      for (const a of list) {
        if (!a.ok) continue;
        try {
          const j = await zget(base, "/api/v2/users/" + a.zendesk_id + "/group_memberships.json");
          a.groupes = (j.group_memberships || []).map((g: any) => g.group_id);
        } catch (e) {
          a.groupes_erreur = String((e as Error).message || e);
        }
      }
      out.agents = list;
    }

    // Membres d'un groupe : { "groupe": "360003100139" } → agents du groupe (nom exact dans Zendesk, e-mail)
    if (body.groupe) {
      const gid = String(body.groupe).trim();
      if (!/^\d+$/.test(gid)) throw new Error("Identifiant de groupe invalide : " + gid);
      const ids: number[] = [];
      let next: string | null = "/api/v2/groups/" + gid + "/memberships.json?page[size]=100";
      while (next) {
        const j = await zget(base, next);
        for (const m of j.group_memberships || []) ids.push(m.user_id);
        next = j.meta?.has_more && j.links?.next ? j.links.next.replace(base, "") : null;
      }
      const members: any[] = [];
      for (let i = 0; i < ids.length; i += 100) {
        const j = await zget(base, "/api/v2/users/show_many.json?ids=" + ids.slice(i, i + 100).join(","));
        members.push(...(j.users || []));
      }
      out.membres = members
        .map((u) => ({ nom: u.name, email: u.email, zendesk_id: u.id, actif: u.active !== false && !u.suspended }))
        .sort((a, b) => a.nom.localeCompare(b.nom, "fr"));
    }

    // Noms des groupes cités (tickets et agents), pour un affichage lisible
    const gids = new Set<number>();
    for (const t of (out.tickets as any[]) || []) if (t.groupe_id) gids.add(t.groupe_id);
    for (const a of (out.agents as any[]) || []) for (const g of a.groupes || []) gids.add(g);
    if (body.groupe && /^\d+$/.test(String(body.groupe).trim())) gids.add(Number(String(body.groupe).trim()));
    if (gids.size) {
      try {
        const names: Record<string, string> = {};
        let next: string | null = "/api/v2/groups.json?page[size]=100";
        while (next) {
          const j = await zget(base, next);
          for (const g of j.groups || []) names[String(g.id)] = g.name;
          next = j.meta?.has_more && j.links?.next ? j.links.next.replace(base, "") : null;
        }
        out.groupes = Object.fromEntries([...gids].map((id) => [String(id), names[String(id)] || "?"]));
      } catch (e) {
        out.groupes_erreur = String((e as Error).message || e);
      }
    }

    // Contrôle croisé : { "verifier": [ { "ticket": "123", "agent": "Prénom Nom" } ] } (avec tickets et agents fournis)
    if (Array.isArray(body.verifier) && out.tickets && out.agents) {
      const tk: Record<string, any> = {}, ag: Record<string, any> = {};
      for (const t of out.tickets as any[]) tk[t.id] = t;
      for (const a of out.agents as any[]) ag[norm(a.nom)] = a;
      out.verification = body.verifier.map((v: any) => {
        const t = tk[String(v.ticket).trim()], a = ag[norm(v.agent)];
        const r: any = { ticket: String(v.ticket), agent: v.agent };
        if (!t || !t.ok) return { ...r, ok: false, raison: t ? t.raison : "ticket non vérifié" };
        if (!a || !a.ok) return { ...r, ok: false, raison: a ? a.raison : "agent non vérifié" };
        const gname = (id: number) => ((out.groupes as any) || {})[String(id)] || String(id);
        if (t.groupe_id && a.groupes && !a.groupes.includes(t.groupe_id)) {
          // Ticket hors des groupes de l'agent : il faudra le déplacer dans le groupe de l'agent
          if (a.groupes.length === 1) {
            return { ...r, ok: true, nouveau_groupe_id: a.groupes[0], note: "le ticket passera du groupe « " + gname(t.groupe_id) + " » au groupe « " + gname(a.groupes[0]) + " »" };
          }
          return { ...r, ok: false, raison: a.groupes.length ? "l'agent est dans plusieurs groupes : groupe de destination à choisir" : "l'agent n'est dans aucun groupe" };
        }
        return { ...r, ok: true };
      });
    }

    return reply(out);
  } catch (e) {
    return reply({ ...out, erreur: String((e as Error).message || e) }, 502);
  }
});

// ===================== Lecture Zendesk avec le droit « read » (actions challenge, pris, orgs) =====================
// Même code que dans les anciennes fonctions ; jeton à part, pour ne pas changer celui de la vérification.
let lectureCached: { token: string; until: number } | null = null;
async function lectureToken(base: string): Promise<string> {
  if (lectureCached && Date.now() < lectureCached.until) return lectureCached.token;
  const r = await fetch(base + "/oauth/tokens", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      grant_type: "client_credentials",
      client_id: Deno.env.get("ZENDESK_CLIENT_ID"),
      client_secret: Deno.env.get("ZENDESK_CLIENT_SECRET"),
      scope: "read",
    }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) {
    throw new Error("Jeton OAuth refusé par Zendesk (" + r.status + ") : " + (j.error_description || j.error || JSON.stringify(j)));
  }
  lectureCached = { token: j.access_token, until: Date.now() + (j.expires_in || 1800) * 1000 - 60_000 };
  return lectureCached.token;
}

async function lectureGet(base: string, path: string) {
  const r = await zfetch(base + path, { headers: { Authorization: "Bearer " + (await lectureToken(base)) } });
  if (r.status === 401) lectureCached = null;
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error("Zendesk " + r.status + " sur " + path.split("?")[0] + " : " + JSON.stringify(j));
  return j;
}

// ===================== Action « challenge » (ancienne fonction zendesk-challenge) =====================
// Action « challenge » : LECTURE SEULE, ne modifie rien dans Zendesk.
// Recherche les tickets portant le tag « ticket_challenge », sans agent affecté, au statut Nouveau ou Ouvert,
// dans les groupes « FR - Assistance N1 - ICS », « FR - Assistance N2 - ICS » ou « CE - Customer Support »,
// et renvoie pour chacun : ID, Créé le, Catégorie, Sujet, Organisation, Demandeur.
// Corps : {} (aucun paramètre). Réponse : { tickets: [...], total, avertissements? }
//
// Mêmes secrets que zendesk-verif (ZENDESK_SUBDOMAIN, ZENDESK_CLIENT_ID, ZENDESK_CLIENT_SECRET).
// Test depuis le tableau de bord : en-tête « x-cle-admin » = clé secrète du projet.

const challenge_TAG = "ticket_challenge";
// Groupes retenus : identifiants déjà connus (ils restent valables si un groupe est renommé),
// complétés par les groupes retrouvés par leur nom dans Zendesk (pour ceux dont on n'a pas l'identifiant)
const challenge_GROUPS: Record<string, string> = {
  "360003100119": "FR - Assistance N1 - ICS",
  "360003100139": "FR - Assistance N2 - ICS",
};
const challenge_GROUP_NAMES = ["FR - Assistance N1 - ICS", "FR - Assistance N2 - ICS", "CE - Customer Support"];
// La recherche Zendesk (/api/v2/search) exige le droit de lecture général « read » (lecture seule sur tout le compte)
const challenge_SCOPE = "read";







const challenge_norm = (s: string) =>
  String(s || "").trim().toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/\s+/g, " ");

// Date de création au format jj/mm/aaaa, heure de Paris (même format que la saisie manuelle)
function challenge_frDay(iso: string): string {
  if (!iso) return "";
  return new Intl.DateTimeFormat("fr-FR", { timeZone: "Europe/Paris", day: "2-digit", month: "2-digit", year: "numeric" })
    .format(new Date(iso));
}

// Récupère des objets par paquets de 100 (show_many), en ignorant les erreurs : un nom manquant n'empêche pas l'import
async function challenge_namesById(base: string, kind: "users" | "organizations", ids: number[], warn: string[]) {
  const out: Record<string, string> = {};
  const uniq = [...new Set(ids.filter(Boolean))];
  for (let i = 0; i < uniq.length; i += 100) {
    try {
      const j = await lectureGet(base, "/api/v2/" + kind + "/show_many.json?ids=" + uniq.slice(i, i + 100).join(","));
      for (const x of j[kind] || []) out[String(x.id)] = x.name;
    } catch (e) {
      warn.push((kind === "users" ? "Demandeurs" : "Organisations") + " non lus : " + String((e as Error).message || e));
      break;
    }
  }
  return out;
}

async function actionChallenge(base: string, body: any): Promise<Response> {
  const warn: string[] = [];

  try {
    // 0. Groupes retenus : identifiants connus + groupes retrouvés par leur nom
    const groups: Record<string, string> = { ...challenge_GROUPS };
    const wanted = challenge_GROUP_NAMES.map(challenge_norm);
    let gnext: string | null = "/api/v2/groups.json?page[size]=100";
    while (gnext) {
      const j = await lectureGet(base, gnext);
      for (const g of j.groups || []) if (wanted.includes(challenge_norm(g.name))) groups[String(g.id)] = g.name;
      gnext = j.meta?.has_more && j.links?.next ? j.links.next.replace(base, "") : null;
    }
    const foundNames = Object.values(groups).map(challenge_norm);
    const missingGroups = challenge_GROUP_NAMES.filter((n) => !foundNames.includes(challenge_norm(n)));
    if (missingGroups.length) warn.push("Groupes introuvables dans Zendesk : " + missingGroups.join(", ") + ".");

    // 1. Recherche : tag, sans assigné, statut Nouveau ou Ouvert (status<pending = new + open)
    const query = "type:ticket tags:" + challenge_TAG + " assignee:none status<pending";
    const found: any[] = [];
    let next: string | null = "/api/v2/search.json?per_page=100&sort_by=created_at&sort_order=asc&query=" + encodeURIComponent(query);
    while (next && found.length < 1000) { // la recherche Zendesk plafonne à 1000 résultats
      const j = await lectureGet(base, next);
      found.push(...(j.results || []));
      next = j.next_page ? j.next_page.replace(base, "") : null;
    }
    // Double contrôle (l'index de recherche Zendesk peut avoir quelques minutes de retard) + filtre sur les groupes retenus
    const tickets = found.filter((t) =>
      t.result_type !== "user" && !t.assignee_id && (t.status === "new" || t.status === "open") && (t.tags || []).includes(challenge_TAG) &&
      groups[String(t.group_id)] !== undefined
    );
    const horsGroupe = found.length - tickets.length;

    // 2. Catégorie : champ personnalisé « Catégorie » (valeur technique → libellé affiché)
    let catField: any = null;
    try {
      const j = await lectureGet(base, "/api/v2/ticket_fields.json?page[size]=100");
      // Plusieurs champs « Category » existent : on garde celui des catégories françaises (Atelier, Magasin…)
      const cats = (j.ticket_fields || []).filter((f: any) => f.active !== false && ["categorie", "category"].includes(challenge_norm(f.title)));
      catField = cats.find((f: any) => (f.custom_field_options || []).some((o: any) =>
        ["atelier", "magasin", "comptabilite"].includes(challenge_norm(String(o.name).split("::").pop()!)))) || cats[0];
      if (!catField) warn.push("Aucun champ « Catégorie » trouvé dans Zendesk : colonne laissée vide.");
    } catch (e) {
      warn.push("Champs Zendesk non lus : " + String((e as Error).message || e));
    }
    const catLabel = (t: any) => {
      if (!catField) return "";
      const v = (t.custom_fields || []).find((c: any) => c.id === catField.id)?.value;
      if (v == null || v === "") return "";
      const opt = (catField.custom_field_options || []).find((o: any) => o.value === v);
      return String(opt ? opt.name : v).split("::").pop()!.trim(); // options imbriquées « A::B » → « B »
    };

    // 3. Noms des demandeurs et des organisations
    const users = await challenge_namesById(base, "users", tickets.map((t) => t.requester_id), warn);
    const orgs = await challenge_namesById(base, "organizations", tickets.map((t) => t.organization_id), warn);

    return reply({
      total: tickets.length,
      tickets: tickets.map((t) => ({
        id: String(t.id),
        cree_le: challenge_frDay(t.created_at),
        categorie: catLabel(t),
        sujet: t.subject || "",
        organisation: orgs[String(t.organization_id)] || "",
        demandeur: users[String(t.requester_id)] || "",
        statut: t.status,
        groupe: groups[String(t.group_id)],
      })),
      ecartes: horsGroupe || undefined, // trouvés par la recherche mais hors groupes retenus (ou plus éligibles)
      groupes_retenus: groups,
      avertissements: warn.length ? warn : undefined,
      categorie_champ: catField ? catField.title : undefined,
    });
  } catch (e) {
    return reply({ erreur: String((e as Error).message || e), avertissements: warn.length ? warn : undefined }, 502);
  }
}

// ===================== Action « pris » (ancienne fonction zendesk-pris) =====================
// Action « pris » : LECTURE SEULE, ne modifie rien dans Zendesk.
// Remplace l'export Excel de la vue « Tickets pris par les consultants ». Reprend les conditions de la vue :
//   - Marqueurs contient « ticket_challenge »
//   - Assigné : affecté à quelqu'un
//   - Produit présent, Catégorie présente
//   - Type d'assistance est « Agent »
//   - Temps écoulé depuis l'affectation < 720 h (30 jours), d'après la date de dernière affectation (assigned_at)
// Renvoie pour chaque ticket : ID, Affecté (date d'affectation), Catégorie, Sujet, Organisation, Demandeur, Assigné.
// Corps : {} ou { "jours": 30 } ou { "depuis": "2026-11-17T08:00:00Z" } (affectés après cette date, 30 jours au plus).
//
// Mêmes secrets que les autres fonctions Zendesk. Test : en-tête « x-cle-admin » = clé secrète du projet.

const pris_TAG = "ticket_challenge";
const pris_SCOPE = "read"; // la recherche Zendesk exige le droit de lecture général

// Champs personnalisés, retrouvés par leur titre (français ou anglais)
const pris_FIELD_TITLES = {
  produit: ["produit", "product"],
  categorie: ["categorie", "category"],
  assistance: ["type d'assistance", "type d’assistance", "type dassistance", "assistance type", "support type", "type of assistance"],
};







const pris_norm = (s: string) =>
  String(s || "").trim().toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/\s+/g, " ");

function pris_frDay(iso: string): string {
  if (!iso) return "";
  return new Intl.DateTimeFormat("fr-FR", { timeZone: "Europe/Paris", day: "2-digit", month: "2-digit", year: "numeric" })
    .format(new Date(iso));
}

async function pris_namesById(base: string, kind: "users" | "organizations", ids: number[], warn: string[]) {
  const out: Record<string, string> = {};
  const uniq = [...new Set(ids.filter(Boolean))];
  for (let i = 0; i < uniq.length; i += 100) {
    try {
      const j = await lectureGet(base, "/api/v2/" + kind + "/show_many.json?ids=" + uniq.slice(i, i + 100).join(","));
      for (const x of j[kind] || []) out[String(x.id)] = x.name;
    } catch (e) {
      warn.push((kind === "users" ? "Noms des personnes" : "Organisations") + " non lus : " + String((e as Error).message || e));
      break;
    }
  }
  return out;
}

async function actionPris(base: string, body: any): Promise<Response> {
  const days = Math.min(Math.max(Number(body.jours) || 30, 1), 90);
  let since = Date.now() - days * 24 * 3600 * 1000; // 720 h pour 30 jours
  // « depuis » (date ISO, ex. dernier import) : ne garde que les tickets affectés après cette date, dans la limite de « jours »
  const depuis = body.depuis ? new Date(body.depuis).getTime() : NaN;
  if (!isNaN(depuis) && depuis > since) since = depuis;
  const warn: string[] = [];

  try {
    // 1. Champs personnalisés : Produit, Catégorie, Type d'assistance
    const fj = await lectureGet(base, "/api/v2/ticket_fields.json?page[size]=100");
    const all: any[] = fj.ticket_fields || [];
    const active = all.filter((f) => f.active !== false);
    const titled = (titles: string[]) => active.filter((f) => titles.includes(pris_norm(f.title)) || titles.includes(pris_norm(f.title_in_portal)));
    const optNames = (f: any) => (f.custom_field_options || []).map((o: any) => pris_norm(String(o.name).split("::").pop()!));
    // Produit : par son titre
    const fProduit = titled(pris_FIELD_TITLES.produit)[0];
    // Catégorie : plusieurs champs « Category » existent ; on garde celui des catégories françaises (Atelier, Magasin…)
    const cats = titled(pris_FIELD_TITLES.categorie);
    const fCat = cats.find((f) => optNames(f).some((n: string) => ["atelier", "magasin", "comptabilite"].includes(n))) || cats[0];
    // Type d'assistance : identifiant fixé par le secret ZENDESK_CHAMP_ASSISTANCE s'il existe ; sinon son titre,
    // ou le seul champ dont une option s'appelle « Agent »
    const forcedId = Number(Deno.env.get("ZENDESK_CHAMP_ASSISTANCE") || 0);
    const withAgent = active.filter((f) => optNames(f).includes("agent"));
    const fAssist = (forcedId ? active.find((f) => f.id === forcedId) : undefined) ||
      titled(pris_FIELD_TITLES.assistance)[0] || (withAgent.length === 1 ? withAgent[0] : undefined);
    // « Type d'assistance » n'est pas un champ de ticket personnalisé dans ce Zendesk (critère interne des vues).
    // Il reste facultatif : sans lui, le filtre « assigné à un consultant connu » (fait par le programme) en tient lieu.
    const missing = [!fProduit && "Produit", !fCat && "Catégorie", forcedId && !fAssist && "Type d'assistance"].filter(Boolean);
    if (missing.length) {
      // Diagnostic : listes déroulantes dont un titre, une option ou une valeur évoque « agent » ou « assistance »
      const hint = (s: unknown) => /agent|assist|support|type/.test(pris_norm(String(s ?? "")));
      return reply({
        erreur: "Champs Zendesk introuvables : " + missing.join(", ") + ".",
        champs_candidats: active
          .filter((f) => (f.custom_field_options || []).length &&
            (hint(f.title) || hint(f.title_in_portal) || (f.custom_field_options || []).some((o: any) => hint(o.name) || hint(o.value))))
          .map((f) => ({
            id: f.id, titre: f.title, titre_portail: f.title_in_portal,
            options: (f.custom_field_options || []).map((o: any) => o.name + " [" + o.value + "]"),
          })),
      }, 500);
    }
    // Valeur « Agent » du type d'assistance (valeur technique de l'option)
    // Option « Agent » : nom exact, ou valeur technique imposée par le secret ZENDESK_VALEUR_AGENT
    const forcedValue = (Deno.env.get("ZENDESK_VALEUR_AGENT") || "").trim();
    const agentValues: unknown[] = !fAssist ? [] : forcedValue ? [forcedValue] : (fAssist.custom_field_options || [])
      .filter((o: any) => pris_norm(String(o.name).split("::").pop()!) === "agent").map((o: any) => o.value);
    if (!fAssist) warn.push("Critère « Type d'assistance = Agent » non appliqué (pas de champ correspondant) : seuls les tickets assignés à un consultant connu sont comptés.");
    if (fAssist && !agentValues.length) {
      return reply({
        erreur: "Option « Agent » introuvable dans le champ « " + fAssist.title + " ».",
        options_disponibles: (fAssist.custom_field_options || []).map((o: any) => o.name),
      }, 500);
    }
    const champsUtilises = {
      produit: fProduit.title + " (" + fProduit.id + ")",
      categorie: fCat.title + " (" + fCat.id + ")",
      type_assistance: fAssist ? fAssist.title + " (" + fAssist.id + ")" : "non appliqué",
    };

    // 2. Présélection par la recherche : tag + affecté + mis à jour depuis la date limite.
    //    (Une affectation met le ticket à jour : aucun ticket affecté dans la période n'est écarté.
    //     Le vrai filtre sur la date d'affectation est fait ensuite, sur assigned_at.)
    const sinceDay = new Date(since - 24 * 3600 * 1000).toISOString().slice(0, 10); // un jour de marge (fuseaux)
    const query = "type:ticket tags:" + pris_TAG + " -assignee:none updated>" + sinceDay;
    const found: any[] = [];
    let next: string | null = "/api/v2/search.json?per_page=100&query=" + encodeURIComponent(query);
    while (next && found.length < 1000) {
      const j = await lectureGet(base, next);
      found.push(...(j.results || []).filter((t: any) => t.result_type === "ticket" || t.subject !== undefined));
      next = j.next_page ? j.next_page.replace(base, "") : null;
    }
    if (found.length >= 1000) warn.push("Plus de 1000 tickets présélectionnés : la recherche Zendesk s'arrête à 1000, la liste peut être incomplète.");

    // 3. Conditions sur les champs (comme la vue)
    const val = (t: any, f: any) => (t.custom_fields || []).find((c: any) => c.id === f.id)?.value;
    const present = (v: unknown) => v != null && v !== "" && !(Array.isArray(v) && !v.length);
    const candidates = found.filter((t) =>
      t.assignee_id && (t.tags || []).includes(pris_TAG) &&
      present(val(t, fProduit)) && present(val(t, fCat)) && (!fAssist || agentValues.includes(val(t, fAssist)))
    );

    // 4. Date de dernière affectation (métriques du ticket), par paquets de 100
    const assignedAt: Record<string, string> = {};
    const ids = candidates.map((t) => t.id);
    for (let i = 0; i < ids.length; i += 100) {
      const j = await lectureGet(base, "/api/v2/tickets/show_many.json?include=metric_sets&ids=" + ids.slice(i, i + 100).join(","));
      for (const m of j.metric_sets || []) if (m.assigned_at) assignedAt[String(m.ticket_id)] = m.assigned_at;
    }
    const noMetric = candidates.filter((t) => !assignedAt[String(t.id)]).length;
    if (noMetric) warn.push(noMetric + " ticket(s) sans date d'affectation dans Zendesk : écartés.");
    const tickets = candidates.filter((t) => {
      const a = assignedAt[String(t.id)];
      return a && new Date(a).getTime() >= since;
    }).sort((a, b) => assignedAt[String(b.id)].localeCompare(assignedAt[String(a.id)]));

    // 5. Noms (assigné, demandeur, organisation) et libellé de la catégorie
    const users = await pris_namesById(base, "users", tickets.flatMap((t) => [t.assignee_id, t.requester_id]), warn);
    const orgs = await pris_namesById(base, "organizations", tickets.map((t) => t.organization_id), warn);
    const catLabel = (t: any) => {
      const v = val(t, fCat);
      const opt = (fCat.custom_field_options || []).find((o: any) => o.value === v);
      return String(opt ? opt.name : v ?? "").split("::").pop()!.trim();
    };

    return reply({
      total: tickets.length,
      periode: "affectés depuis le " + new Date(since).toLocaleString("fr-FR", { timeZone: "Europe/Paris" }),
      tickets: tickets.map((t) => ({
        id: String(t.id),
        affecte: pris_frDay(assignedAt[String(t.id)]),
        categorie: catLabel(t),
        sujet: t.subject || "",
        organisation: orgs[String(t.organization_id)] || "",
        demandeur: users[String(t.requester_id)] || "",
        assigne: users[String(t.assignee_id)] || "",
      })),
      avertissements: warn.length ? warn : undefined,
      champs_utilises: champsUtilises,
    });
  } catch (e) {
    return reply({ erreur: String((e as Error).message || e), avertissements: warn.length ? warn : undefined }, 502);
  }
}

// ===================== Action « orgs » (ancienne fonction zendesk-orgs) =====================
// Action « orgs » : LECTURE SEULE, ne modifie rien dans Zendesk.
// Liste les organisations Zendesk et leur code de groupe client, porté par un tag « grp_c… » (ex. grp_c100517).
// Sert à rassembler automatiquement les organisations d'un même groupe dans l'onglet Statistiques client.
// Corps :
//   { "noms": ["…", …] }           → groupe de ces organisations (60 au plus) et nom proposé de chaque groupe
//                                    (utilisé par le programme ; recherche ciblée, sans relire toutes les organisations)
//   {}                             → résumé (compteurs, plus gros groupes, exemples)
//   { "groupe": "grp_c100517" }    → organisations de ce groupe
//   { "recherche": "kroely" }      → organisations dont le nom contient ce texte (50 au plus)
//   { "complet": true }            → toute la liste (volumineux)
//
// Mêmes secrets que les autres fonctions Zendesk. Test : en-tête « x-cle-admin » = clé secrète du projet.

const orgs_SCOPE = "read";
const orgs_GRP = /^grp_c/i;







// Nom proposé pour un groupe : l'organisation qui porte son numéro (grp_c101043 → « … (C101043) »),
// sinon celle qui contient « HOLDING », sinon la première ; sans « - HOLDING » ni le numéro entre parenthèses
function orgs_groupName(code: string, membres: string[]): string {
  const num = code.replace(/^grp_c/i, "");
  const pick = membres.find((m) => new RegExp("\\(C?" + num + "\\)", "i").test(m)) ||
    membres.find((m) => /holding/i.test(m)) || membres[0] || code;
  return pick.replace(/\s*\((C?\d+)\)\s*$/i, "").replace(/\s*-\s*holding\b/i, "").replace(/\s+/g, " ").trim() || code;
}

async function actionOrgs(base: string, body: any): Promise<Response> {

  try {
    // Recherche ciblée : { "noms": ["MAURIN - HOLDING (C101043)", …] } (60 au plus)
    // → { organisations: [{ nom, trouve, groupe }], groupes: { grp_c…: { nom_propose, membres, total } } }
    if (Array.isArray(body.noms)) {
      const noms: string[] = [...new Set(body.noms.map((n: unknown) => String(n || "").trim()).filter(Boolean))].slice(0, 60) as string[];
      const found: { nom: string; trouve: boolean; groupe: string | null }[] = [];
      for (let i = 0; i < noms.length; i += 5) { // 5 recherches à la fois
        await Promise.all(noms.slice(i, i + 5).map(async (nom) => {
          const j = await lectureGet(base, "/api/v2/organizations/search.json?name=" + encodeURIComponent(nom));
          const o = (j.organizations || [])[0];
          const grp = o ? (o.tags || []).find((t: string) => orgs_GRP.test(t)) || null : null;
          found.push({ nom, trouve: !!o, groupe: grp });
        }));
      }
      // Pour chaque groupe trouvé : ses organisations, et un nom proposé
      const groupes: Record<string, { nom_propose: string; membres: string[]; total: number }> = {};
      const codes = [...new Set(found.map((f) => f.groupe).filter(Boolean))] as string[];
      for (let i = 0; i < codes.length; i += 5) {
        await Promise.all(codes.slice(i, i + 5).map(async (code) => {
          const j = await lectureGet(base, "/api/v2/search.json?per_page=100&query=" + encodeURIComponent("type:organization tags:" + code));
          const membres = (j.results || []).map((o: any) => String(o.name)).sort((a: string, b: string) => a.localeCompare(b, "fr"));
          groupes[code] = { nom_propose: orgs_groupName(code, membres), membres: membres.slice(0, 15), total: j.count || membres.length };
        }));
      }
      return reply({ organisations: found, groupes });
    }

    // Toutes les organisations, par pages de 100 (pagination par curseur)
    const orgs: any[] = [];
    let next: string | null = "/api/v2/organizations.json?page[size]=100";
    while (next) {
      const j = await lectureGet(base, next);
      orgs.push(...(j.organizations || []));
      next = j.meta?.has_more && j.links?.next ? j.links.next.replace(base, "") : null;
    }
    const out = orgs.map((o) => {
      const grps = (o.tags || []).filter((t: string) => orgs_GRP.test(t));
      return { nom: o.name, groupe: grps[0] || null, autres_groupes: grps.length > 1 ? grps.slice(1) : undefined };
    }).sort((a, b) => String(a.nom).localeCompare(String(b.nom), "fr"));
    const resume = {
      total: out.length,
      avec_groupe: out.filter((o) => o.groupe).length,
      sans_groupe: out.filter((o) => !o.groupe).length,
      plusieurs_groupes: out.filter((o) => o.autres_groupes).length,
      groupes_distincts: new Set(out.filter((o) => o.groupe).map((o) => o.groupe)).size,
    };
    const norm = (s: string) => String(s || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").trim();
    // { "groupe": "grp_c100517" } → les organisations de ce groupe
    if (body.groupe) {
      const g = norm(body.groupe);
      return reply({ ...resume, groupe: body.groupe, organisations: out.filter((o) => [o.groupe, ...(o.autres_groupes || [])].some((x) => norm(x) === g)) });
    }
    // { "recherche": "kroely" } → les organisations dont le nom contient ce texte (50 au plus)
    if (body.recherche) {
      const q = norm(body.recherche), hits = out.filter((o) => norm(o.nom).includes(q));
      return reply({ ...resume, recherche: body.recherche, trouvees: hits.length, organisations: hits.slice(0, 50) });
    }
    // { "complet": true } → toute la liste (volumineux)
    if (body.complet) return reply({ ...resume, organisations: out });
    // Par défaut : le résumé, les 15 plus gros groupes, les organisations à plusieurs groupes et un échantillon sans groupe
    const sizes: Record<string, number> = {};
    for (const o of out) if (o.groupe) sizes[o.groupe] = (sizes[o.groupe] || 0) + 1;
    return reply({
      ...resume,
      plus_gros_groupes: Object.entries(sizes).sort((a, b) => b[1] - a[1]).slice(0, 15).map(([groupe, n]) => ({ groupe, organisations: n })),
      exemples_plusieurs_groupes: out.filter((o) => o.autres_groupes).slice(0, 10),
      exemples_sans_groupe: out.filter((o) => !o.groupe).slice(0, 10).map((o) => o.nom),
    });
  } catch (e) {
    return reply({ erreur: String((e as Error).message || e) }, 502);
  }
}
