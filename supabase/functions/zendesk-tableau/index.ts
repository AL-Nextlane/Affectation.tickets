// Fonction Supabase « zendesk-tableau » : LECTURE SEULE, ne modifie rien dans Zendesk.
// Sert uniquement au tableau de bord support (support-dashboard-v2). Séparée de zendesk-verif pour que les
// évolutions du tableau de bord n'obligent jamais à redéployer zendesk-verif (validation de session de l'affectation).
// - Corps vide {}                       → test de connexion : renvoie le compte Zendesk utilisé
// - { action: "agent", zendesk_id? | email?, jours? } → tickets non résolus d'un agent + compteurs
//
// Mêmes secrets que zendesk-verif (Edge Functions > Secrets, partagés par toutes les fonctions du projet) :
//   ZENDESK_SUBDOMAIN, ZENDESK_CLIENT_ID, ZENDESK_CLIENT_SECRET
// SUPABASE_URL et SUPABASE_ANON_KEY sont fournis automatiquement par Supabase.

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

// ===================== Lecture Zendesk avec le droit « read » (même code que dans zendesk-verif) =====================
// Jeton OAuth « client credentials » limité à la lecture, gardé en mémoire tant que l’instance vit.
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
  if (body.action === "agent") return await actionAgent(base, body);
  if (body.action) return reply({ erreur: "Action inconnue : " + body.action + " (agent)" }, 400);

  // Test de connexion : compte Zendesk au nom duquel la fonction lit
  try {
    const me = (await lectureGet(base, "/api/v2/users/me.json")).user;
    return reply({ connexion: { ok: true, compte: me?.name, role: me?.role } });
  } catch (e) {
    return reply({ erreur: String((e as Error).message || e) }, 502);
  }
});

// ===================== Action « agent » (tableau de bord support, support-dashboard-v2) =====================
// LECTURE SEULE, ne modifie rien dans Zendesk. Jeton « read ».
//
// { action: "agent", zendesk_id?: "123", email?: "x@y", jours?: 30 }
//   → tickets non résolus de l'agent (nouveau, ouvert, en attente, en pause) et compteurs :
//     { agent: { nom, email, zendesk_id }, compteurs: { total, en_cours, attente_client, pause_rd, pause_autre,
//       resolus_periode, periode_jours }, tickets: [...] }
//     Chaque ticket : id, lien, statut, etat (en_cours | attente_client | pause_rd | pause_autre), sujet, organisation,
//     demandeur, groupe, categorie, produit, motif_pause, temps_passe_sec, cree_le, maj_le, age_jours, challenge.
//
// Test depuis le tableau de bord : en-tête « x-cle-admin » = clé secrète du projet.

// Noms par défaut des groupes principaux (complétés par la liste des groupes Zendesk)
const tdb_GROUPES: Record<string, string> = {
  "360003100119": "FR - Assistance N1 - ICS",
  "360003100139": "FR - Assistance N2 - ICS",
  "26863683724828": "CE - Customer Support",
};
const tdb_CHAMP_CATEGORIE = 31251569;
const tdb_CHAMP_PRODUIT = 31252289;
const tdb_PAUSE_RD = "pause_dev"; // option « Awaiting the Development Department » du champ « On-hold reason »
const tdb_JOUR = 24 * 3600 * 1000;

const tdb_norm = (s: string) =>
  String(s || "").trim().toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/\s+/g, " ");

// Suite des pages d'une liste Zendesk (curseur « links.next » ou ancienne pagination « next_page »)
const tdb_suivante = (base: string, j: any): string | null =>
  j.meta?.has_more && j.links?.next ? j.links.next.replace(base, "") : j.next_page ? String(j.next_page).replace(base, "") : null;

// Champs utiles : Catégorie, Produit, motif de pause, temps passé (chacun facultatif)
async function tdb_champs(base: string, warn: string[]) {
  const all: any[] = [];
  try {
    let next: string | null = "/api/v2/ticket_fields.json?page[size]=100";
    while (next) {
      const j = await lectureGet(base, next);
      all.push(...(j.ticket_fields || []));
      next = tdb_suivante(base, j);
    }
  } catch (e) {
    warn.push("Champs Zendesk non lus : " + String((e as Error).message || e));
  }
  const titre = (f: any, t: string[]) => t.includes(tdb_norm(f.title)) || t.includes(tdb_norm(f.title_in_portal));
  const cats = all.filter((f) => titre(f, ["categorie", "category"]));
  const champs = {
    categorie: all.find((f) => f.id === tdb_CHAMP_CATEGORIE) ||
      cats.find((f) => (f.custom_field_options || []).some((o: any) =>
        ["atelier", "magasin", "comptabilite"].includes(tdb_norm(String(o.name).split("::").pop()!)))) || cats[0],
    produit: all.find((f) => f.id === tdb_CHAMP_PRODUIT) || all.find((f) => titre(f, ["produit", "product"])),
    pause: all.find((f) => (f.custom_field_options || []).some((o: any) => o.value === tdb_PAUSE_RD)),
    temps: all.find((f) => /total time spent|temps total passe/.test(tdb_norm(f.title))),
  };
  if (all.length) {
    const manquants = [!champs.categorie && "Catégorie", !champs.produit && "Produit",
      !champs.pause && "On-hold reason", !champs.temps && "Total time spent"].filter(Boolean);
    if (manquants.length) warn.push("Champs introuvables (colonnes laissées vides) : " + manquants.join(", ") + ".");
  }
  return champs;
}

const tdb_valeur = (t: any, f: any) => f ? (t.custom_fields || []).find((c: any) => c.id === f.id)?.value : undefined;
// Libellé affiché d'une liste déroulante (options imbriquées « A::B » → « B »)
function tdb_libelle(t: any, f: any): string {
  const v = tdb_valeur(t, f);
  if (v == null || v === "") return "";
  const opt = (f.custom_field_options || []).find((o: any) => o.value === v);
  return String(opt ? opt.name : v).split("::").pop()!.trim();
}

// Recherche Zendesk complète (1000 résultats au plus : limite de l'API)
async function tdb_recherche(base: string, query: string, warn: string[]) {
  const found: any[] = [];
  let next: string | null = "/api/v2/search.json?per_page=100&sort_by=created_at&sort_order=asc&query=" + encodeURIComponent(query);
  while (next && found.length < 1000) {
    const j = await lectureGet(base, next);
    found.push(...(j.results || []).filter((t: any) => t.result_type === "ticket" || t.subject !== undefined));
    next = j.next_page ? String(j.next_page).replace(base, "") : null;
  }
  if (found.length >= 1000) warn.push("Plus de 1000 tickets pour « " + query + " » : liste incomplète (limite de la recherche Zendesk).");
  return found;
}

async function tdb_noms(base: string, kind: "users" | "organizations", ids: number[], warn: string[]) {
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

async function tdb_nomsGroupes(base: string, warn: string[]) {
  const out: Record<string, string> = { ...tdb_GROUPES };
  try {
    let next: string | null = "/api/v2/groups.json?page[size]=100";
    while (next) {
      const j = await lectureGet(base, next);
      for (const g of j.groups || []) out[String(g.id)] = g.name;
      next = tdb_suivante(base, j);
    }
  } catch (e) {
    warn.push("Noms des groupes non lus : " + String((e as Error).message || e));
  }
  return out;
}

// Champs communs d'un ticket pour le tableau de bord
function tdb_ticket(base: string, t: any, champs: any, users: Record<string, string>, orgs: Record<string, string>, groupes: Record<string, string>) {
  const cree = new Date(t.created_at).getTime();
  return {
    id: String(t.id),
    lien: base + "/agent/tickets/" + t.id,
    statut: t.status,
    sujet: t.subject || "",
    organisation: orgs[String(t.organization_id)] || "",
    demandeur: users[String(t.requester_id)] || "",
    groupe: groupes[String(t.group_id)] || (t.group_id ? String(t.group_id) : ""),
    categorie: champs.categorie ? tdb_libelle(t, champs.categorie) : "",
    produit: champs.produit ? tdb_libelle(t, champs.produit) : "",
    cree_le: t.created_at,
    maj_le: t.updated_at,
    age_jours: isNaN(cree) ? null : Math.floor((Date.now() - cree) / tdb_JOUR),
    challenge: (t.tags || []).includes("ticket_challenge"),
  };
}

async function actionAgent(base: string, body: any): Promise<Response> {
  const warn: string[] = [];
  const jours = Math.min(Math.max(Number(body.jours) || 30, 1), 365);
  try {
    // 1. L'agent : par identifiant Zendesk, sinon par e-mail
    const zid = String(body.zendesk_id ?? "").trim();
    const email = String(body.email ?? "").trim();
    let user: any = null;
    if (/^\d+$/.test(zid)) {
      user = (await lectureGet(base, "/api/v2/users/" + zid + ".json")).user;
    } else if (email) {
      const j = await lectureGet(base, "/api/v2/users/search.json?query=" + encodeURIComponent("email:" + email));
      user = (j.users || []).find((u: any) => tdb_norm(u.email) === tdb_norm(email)) || null;
    } else {
      return reply({ erreur: "Indiquer zendesk_id ou email." }, 400);
    }
    if (!user) return reply({ erreur: "Agent introuvable dans Zendesk : " + (zid || email) }, 404);

    // 2. Ses tickets non résolus (nouveau, ouvert, en attente, en pause) ; double contrôle sur l'assigné
    const qui = user.email ? String(user.email).toLowerCase() : String(user.id);
    const found = await tdb_recherche(base, "type:ticket assignee:" + qui + " status<solved", warn);
    const tickets = found.filter((t) => t.assignee_id === user.id && ["new", "open", "pending", "hold"].includes(t.status));

    // 3. Tickets résolus sur la période (nombre seulement)
    let resolus: number | null = null;
    try {
      const depuis = new Date(Date.now() - jours * tdb_JOUR).toISOString().slice(0, 10);
      const j = await lectureGet(base, "/api/v2/search/count.json?query=" +
        encodeURIComponent("type:ticket assignee:" + qui + " solved>=" + depuis));
      resolus = typeof j.count === "number" ? j.count : null;
    } catch (e) {
      warn.push("Résolus non comptés : " + String((e as Error).message || e));
    }

    // 4. Libellés et noms
    const champs = await tdb_champs(base, warn);
    const users = await tdb_noms(base, "users", tickets.map((t) => t.requester_id), warn);
    const orgs = await tdb_noms(base, "organizations", tickets.map((t) => t.organization_id), warn);
    const groupes = await tdb_nomsGroupes(base, warn);

    const etat = (t: any) =>
      t.status === "pending" ? "attente_client"
      : t.status === "hold" ? (tdb_valeur(t, champs.pause) === tdb_PAUSE_RD ? "pause_rd" : "pause_autre")
      : "en_cours";
    const liste = tickets.map((t) => {
      const temps = Number(tdb_valeur(t, champs.temps));
      return {
        ...tdb_ticket(base, t, champs, users, orgs, groupes),
        etat: etat(t),
        motif_pause: t.status === "hold" && champs.pause ? tdb_libelle(t, champs.pause) : "",
        temps_passe_sec: isFinite(temps) && temps > 0 ? temps : null,
      };
    }).sort((a, b) => String(a.cree_le).localeCompare(String(b.cree_le)));
    const nb = (e: string) => liste.filter((t) => t.etat === e).length;

    return reply({
      agent: { nom: user.name, email: user.email, zendesk_id: user.id, actif: user.active !== false && !user.suspended },
      compteurs: {
        total: liste.length,
        en_cours: nb("en_cours"),
        attente_client: nb("attente_client"),
        pause_rd: nb("pause_rd"),
        pause_autre: nb("pause_autre"),
        resolus_periode: resolus,
        periode_jours: jours,
      },
      tickets: liste,
      avertissements: warn.length ? warn : undefined,
    });
  } catch (e) {
    return reply({ erreur: String((e as Error).message || e), avertissements: warn.length ? warn : undefined }, 502);
  }
}
