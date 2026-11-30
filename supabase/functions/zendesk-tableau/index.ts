// Fonction Supabase « zendesk-tableau » : LECTURE SEULE, ne modifie rien dans Zendesk.
// Sert uniquement au tableau de bord support (support-dashboard-v2). Séparée de zendesk-verif pour que les
// évolutions du tableau de bord n'obligent jamais à redéployer zendesk-verif (validation de session de l'affectation).
// - Corps vide {}                       → test de connexion : renvoie le compte Zendesk utilisé
// - { action: "agent", zendesk_id? | email?, jours? } → tickets non résolus d'un agent + compteurs
// - { action: "statuts" }               → statuts de ticket Zendesk (y compris personnalisés) et motifs de pause
// - { action: "client", groupe: "grp_c…" } → tickets sans agent (New, Open) d'un groupe client, groupes N1, N2 et CE
// - { action: "prio" }                  → tickets challenge (tag ticket_challenge) sans agent, New ou Open, N1/N2/CE,
//                                          avec l'heure à laquelle ils ont été mis en prioritaire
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
// Demande de jeton en cours : les lectures lancées en parallèle attendent la même au lieu d'en demander chacune une
let lectureEnCours: Promise<string> | null = null;
function lectureToken(base: string): Promise<string> {
  if (lectureCached && Date.now() < lectureCached.until) return Promise.resolve(lectureCached.token);
  if (!lectureEnCours) lectureEnCours = nouveauJeton(base).finally(() => { lectureEnCours = null; });
  return lectureEnCours;
}
async function nouveauJeton(base: string): Promise<string> {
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
  if (body.action === "statuts") return await actionStatuts(base);
  if (body.action === "client") return await actionClient(base, body);
  if (body.action === "prio") return await actionPrio(base);
  if (body.action) return reply({ erreur: "Action inconnue : " + body.action + " (agent, statuts, client, prio)" }, 400);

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
// { action: "agent", zendesk_id?: "123", email?: "x@y", jours?: 30, aujourdhui?: "AAAA-MM-JJ" }
//   → tickets non résolus de l'agent (nouveau, ouvert, en attente, en pause) et compteurs :
//     { agent: { nom, email, zendesk_id }, compteurs: { total, en_cours, attente_client, pause_rd, pause_autre,
//       resolus_periode, periode_jours, resolus_aujourdhui, aujourdhui }, tickets: [...] }
//     resolus_aujourdhui : tickets de l'agent résolus depuis le début de la journée (date « aujourdhui » envoyée par
//     la page, sinon date à Paris).
//     Chaque ticket : id, statut, etat (en_cours | attente_client | pause_rd = statut « On-hold R&D » | pause_autre), sujet,
//     apercu (250 premiers caractères de la description, pour la bulle au survol), organisation,
//     demandeur, groupe, categorie, produit, motif_pause, temps_passe_sec, cree_le, maj_le, age_jours, challenge,
//     statut_perso_id, statut_perso (statut personnalisé Zendesk, libellé vu par les agents ; vide s'il n'y en a pas).
//     Pas de lien : la page le reconstruit à partir de l'id (https://<instance>.zendesk.com/agent/tickets/<id>).
//     Les champs et les groupes Zendesk sont gardés en mémoire 10 minutes (ils changent rarement), et les lectures
//     indépendantes partent en parallèle, pour répondre plus vite et faire moins d'appels à Zendesk.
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
const tdb_PAUSE_RD = "pause_dev"; // option « Awaiting the Development Department » du champ « On-hold reason » (sert à trouver ce champ)
// Statut personnalisé « On-hold R&D » (catégorie hold) : c'est lui qui définit la pause R&D (choix du 30/11).
// Identifiant relevé le 30/11 avec { action: "statuts" } ; le libellé sert de secours s'il change.
const tdb_STATUT_PAUSE_RD = "12971262361372";
const tdb_LIBELLE_PAUSE_RD = "on-hold r&d";
const tdb_JOUR = 24 * 3600 * 1000;
const tdb_MEMOIRE = 10 * 60 * 1000; // durée de conservation des champs et des groupes

// Mémoire tant que l'instance de la fonction vit (comme le jeton OAuth) ; on ne garde que les lectures complètes
let tdb_champsCache: { until: number; all: any[] } | null = null;
let tdb_groupesCache: { until: number; noms: Record<string, string> } | null = null;
let tdb_statutsCache: { until: number; liste: any[] } | null = null;

// Ordre des catégories de statut Zendesk
const tdb_CATEGORIES = ["new", "open", "pending", "hold", "solved"];

// Statuts de ticket personnalisés (chacun appartient à une catégorie : new, open, pending, hold, solved)
async function tdb_statutsPerso(base: string, warn: string[]) {
  if (tdb_statutsCache && Date.now() < tdb_statutsCache.until) return tdb_statutsCache.liste;
  try {
    const j = await lectureGet(base, "/api/v2/custom_statuses.json");
    const liste = (j.custom_statuses || []).map((s: any) => ({
      id: s.id,
      categorie: s.status_category,
      libelle: s.agent_label,
      libelle_client: s.end_user_label,
      actif: s.active !== false,
      par_defaut: !!s.default,
    })).sort((a: any, b: any) =>
      (tdb_CATEGORIES.indexOf(a.categorie) - tdb_CATEGORIES.indexOf(b.categorie)) ||
      String(a.libelle).localeCompare(String(b.libelle), "fr"));
    tdb_statutsCache = { until: Date.now() + tdb_MEMOIRE, liste };
    return liste;
  } catch (e) {
    warn.push("Statuts personnalisés non lus : " + String((e as Error).message || e));
    return [];
  }
}

// ===================== Action « statuts » : LECTURE SEULE =====================
// { action: "statuts" } → { statuts: [{ id, categorie, libelle, libelle_client, actif, par_defaut }],
//                           motifs_pause: [{ valeur, libelle }], champ_motif }
async function actionStatuts(base: string): Promise<Response> {
  const warn: string[] = [];
  const [statuts, champs] = await Promise.all([tdb_statutsPerso(base, warn), tdb_champs(base, warn)]);
  const motifs = champs.pause
    ? (champs.pause.custom_field_options || []).map((o: any) => ({ valeur: o.value, libelle: String(o.name).split("::").pop()!.trim() }))
    : [];
  return reply({
    statuts,
    motifs_pause: motifs,
    champ_motif: champs.pause ? champs.pause.title : null,
    avertissements: warn.length ? warn : undefined,
  });
}

const tdb_norm = (s: string) =>
  String(s || "").trim().toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/\s+/g, " ");

// Suite des pages d'une liste Zendesk (curseur « links.next » ou ancienne pagination « next_page »)
const tdb_suivante = (base: string, j: any): string | null =>
  j.meta?.has_more && j.links?.next ? j.links.next.replace(base, "") : j.next_page ? String(j.next_page).replace(base, "") : null;

// Champs utiles : Catégorie, Produit, motif de pause, temps passé (chacun facultatif)
async function tdb_champs(base: string, warn: string[]) {
  let all: any[] = [];
  if (tdb_champsCache && Date.now() < tdb_champsCache.until) {
    all = tdb_champsCache.all;
  } else {
    try {
      let next: string | null = "/api/v2/ticket_fields.json?page[size]=100";
      while (next) {
        const j = await lectureGet(base, next);
        all.push(...(j.ticket_fields || []));
        next = tdb_suivante(base, j);
      }
      tdb_champsCache = { until: Date.now() + tdb_MEMOIRE, all };
    } catch (e) {
      warn.push("Champs Zendesk non lus : " + String((e as Error).message || e));
    }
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
  if (tdb_groupesCache && Date.now() < tdb_groupesCache.until) return tdb_groupesCache.noms;
  const out: Record<string, string> = { ...tdb_GROUPES };
  try {
    let next: string | null = "/api/v2/groups.json?page[size]=100";
    while (next) {
      const j = await lectureGet(base, next);
      for (const g of j.groups || []) out[String(g.id)] = g.name;
      next = tdb_suivante(base, j);
    }
    tdb_groupesCache = { until: Date.now() + tdb_MEMOIRE, noms: out };
  } catch (e) {
    warn.push("Noms des groupes non lus : " + String((e as Error).message || e));
  }
  return out;
}

// Aperçu de la description (premier message du ticket) : espaces et retours à la ligne superflus retirés, 250 caractères au plus
const tdb_APERCU = 250;
function tdb_apercu(s: unknown): string {
  const txt = String(s ?? "").replace(/\s+/g, " ").trim();
  return txt.length > tdb_APERCU ? txt.slice(0, tdb_APERCU).replace(/\s+\S*$/, "") + "…" : txt;
}

// Champs communs d'un ticket pour le tableau de bord
function tdb_ticket(base: string, t: any, champs: any, users: Record<string, string>, orgs: Record<string, string>, groupes: Record<string, string>) {
  const cree = new Date(t.created_at).getTime();
  return {
    id: String(t.id),
    statut: t.status,
    sujet: t.subject || "",
    apercu: tdb_apercu(t.description),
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

    const qui = user.email ? String(user.email).toLowerCase() : String(user.id);
    const depuis = new Date(Date.now() - jours * tdb_JOUR).toISOString().slice(0, 10);
    // Date du jour : celle envoyée par la page (heure locale de l'agent), sinon la date à Paris (le serveur est en UTC)
    const aujourdhui = /^\d{4}-\d{2}-\d{2}$/.test(String(body.aujourdhui || "")) ? String(body.aujourdhui)
      : new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Paris" }).format(new Date());
    const compter = (q: string, quoi: string) =>
      lectureGet(base, "/api/v2/search/count.json?query=" + encodeURIComponent(q))
        .then((j: any) => typeof j.count === "number" ? j.count as number : null)
        .catch((e: unknown) => { warn.push(quoi + " non comptés : " + String((e as Error).message || e)); return null; });

    // 2. En parallèle : ses tickets non résolus (nouveau, ouvert, en attente, en pause), le nombre de résolus
    //    sur la période, les champs et les groupes (ces deux derniers souvent déjà en mémoire)
    const [found, resolus, resolusAujourdhui, champs, groupes, statutsPerso] = await Promise.all([
      tdb_recherche(base, "type:ticket assignee:" + qui + " status<solved", warn),
      compter("type:ticket assignee:" + qui + " solved>=" + depuis, "Résolus"),
      compter("type:ticket assignee:" + qui + " solved>=" + aujourdhui, "Résolus du jour"),
      tdb_champs(base, warn),
      tdb_nomsGroupes(base, warn),
      tdb_statutsPerso(base, warn),
    ]);
    const libelleStatut: Record<string, string> = {};
    for (const s of statutsPerso) libelleStatut[String(s.id)] = s.libelle;
    // Double contrôle sur l'assigné
    const tickets = found.filter((t) => t.assignee_id === user.id && ["new", "open", "pending", "hold"].includes(t.status));

    // 3. En parallèle : noms des demandeurs et des organisations de ces tickets seulement
    const [users, orgs] = await Promise.all([
      tdb_noms(base, "users", tickets.map((t) => t.requester_id), warn),
      tdb_noms(base, "organizations", tickets.map((t) => t.organization_id), warn),
    ]);

    const etat = (t: any) =>
      t.status === "pending" ? "attente_client"
      : t.status === "hold" ? (String(t.custom_status_id) === tdb_STATUT_PAUSE_RD ||
          tdb_norm(libelleStatut[String(t.custom_status_id)]) === tdb_LIBELLE_PAUSE_RD ? "pause_rd" : "pause_autre")
      : "en_cours";
    const liste = tickets.map((t) => {
      const temps = Number(tdb_valeur(t, champs.temps));
      return {
        ...tdb_ticket(base, t, champs, users, orgs, groupes),
        etat: etat(t),
        motif_pause: t.status === "hold" && champs.pause ? tdb_libelle(t, champs.pause) : "",
        temps_passe_sec: isFinite(temps) && temps > 0 ? temps : null,
        statut_perso_id: t.custom_status_id ?? null,
        statut_perso: t.custom_status_id != null ? libelleStatut[String(t.custom_status_id)] || "" : "",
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
        resolus_aujourdhui: resolusAujourdhui,
        aujourdhui,
      },
      tickets: liste,
      avertissements: warn.length ? warn : undefined,
    });
  } catch (e) {
    return reply({ erreur: String((e as Error).message || e), avertissements: warn.length ? warn : undefined }, 502);
  }
}

// ===================== Action « client » (module Z-TCP du tableau de bord) : LECTURE SEULE =====================
// { action: "client", groupe: "grp_c100740" }
//   → tickets SANS AGENT, statut New ou Open, dans les groupes N1, N2 et CE, des organisations du groupe client.
//   Les tickets ne portent pas tous le tag grp_c (vérifié le 30/11 sur BPM, 100 organisations) : on prend donc
//     1. TOUS les tickets sans agent, New ou Open, des groupes N1, N2 et CE (6 recherches : groupe × statut, pour rester
//        sous la limite de 1000 résultats par recherche), gardés 1 minute en mémoire et communs à tous les clients ;
//        puis on garde ceux dont l'organisation porte le tag du groupe client (toutes les organisations, sans limite) ;
//     2. plus ceux qui portent le tag eux-mêmes (une recherche), fusionnés sans doublon.
//   { groupe, nom_client, organisations: [{ id, nom }], sources: { par_tag, par_organisation, total }, tickets: [...] }
//   Chaque ticket : mêmes champs que l'action « agent » (id, statut, sujet, apercu, organisation, demandeur, groupe,
//   categorie, produit, cree_le, maj_le, age_jours, challenge, statut_perso_id, statut_perso).
const tdb_MEMOIRE_NONPRIS = 60 * 1000;
let tdb_nonPrisCache: { until: number; tickets: any[] } | null = null;
let tdb_nonPrisEnCours: Promise<any[]> | null = null;

// Tous les tickets sans agent, New ou Open, des groupes N1, N2 et CE (mémoire d'une minute, lecture partagée)
function tdb_nonPris(base: string, warn: string[]): Promise<any[]> {
  if (tdb_nonPrisCache && Date.now() < tdb_nonPrisCache.until) return Promise.resolve(tdb_nonPrisCache.tickets);
  if (!tdb_nonPrisEnCours) {
    tdb_nonPrisEnCours = Promise.all(Object.keys(tdb_GROUPES).flatMap((g) => ["new", "open"].map((s) =>
      tdb_recherche(base, "type:ticket assignee:none status:" + s + " group:" + g, warn))))
      .then((lots) => {
        const tickets = lots.flat();
        tdb_nonPrisCache = { until: Date.now() + tdb_MEMOIRE_NONPRIS, tickets };
        return tickets;
      })
      .finally(() => { tdb_nonPrisEnCours = null; });
  }
  return tdb_nonPrisEnCours;
}

// Toutes les organisations qui portent un tag (toutes les pages de la recherche)
async function tdb_orgsDuTag(base: string, code: string, warn: string[]) {
  const orgs: any[] = [];
  let next: string | null = "/api/v2/search.json?per_page=100&query=" + encodeURIComponent("type:organization tags:" + code);
  while (next && orgs.length < 1000) {
    const j = await lectureGet(base, next);
    orgs.push(...(j.results || []).filter((o: any) => o.result_type === "organization" || o.name !== undefined));
    next = j.next_page ? String(j.next_page).replace(base, "") : null;
  }
  if (orgs.length >= 1000) warn.push("Plus de 1000 organisations pour " + code + " : liste incomplète (limite de la recherche Zendesk).");
  return orgs;
}

// Nom affiché d'un groupe client : l'organisation qui porte son numéro (grp_c100740 → « … (C100740) »),
// sinon celle qui contient « HOLDING », sinon la première ; sans « - HOLDING » ni le numéro (même règle que zendesk-verif)
function tdb_nomClient(code: string, noms: string[]): string {
  const num = code.replace(/^grp_c/i, "");
  const pick = noms.find((m) => new RegExp("\\(C?" + num + "\\)", "i").test(m)) ||
    noms.find((m) => /holding/i.test(m)) || noms[0] || code;
  return pick.replace(/\s*\((C?\d+)\)\s*$/i, "").replace(/\s*-\s*holding\b/i, "").replace(/\s+/g, " ").trim() || code;
}

async function actionClient(base: string, body: any): Promise<Response> {
  const warn: string[] = [];
  const code = String(body.groupe ?? "").trim().toLowerCase();
  if (!/^grp_c\d+$/.test(code)) return reply({ erreur: "Code de groupe client invalide : « " + (body.groupe ?? "") + " » (attendu : grp_c suivi de chiffres)" }, 400);
  try {
    // En parallèle : tickets portant le tag, organisations du groupe, tous les tickets non pris en charge (souvent en
    // mémoire), champs, groupes et statuts
    const [parTag, orgsBrutes, nonPris, champs, groupes, statutsPerso] = await Promise.all([
      tdb_recherche(base, "type:ticket tags:" + code + " assignee:none status<pending", warn),
      tdb_orgsDuTag(base, code, warn),
      tdb_nonPris(base, warn),
      tdb_champs(base, warn),
      tdb_nomsGroupes(base, warn),
      tdb_statutsPerso(base, warn),
    ]);
    const orgs = orgsBrutes.map((o: any) => ({ id: o.id, nom: String(o.name) }))
      .sort((a: any, b: any) => a.nom.localeCompare(b.nom, "fr"));
    if (!orgs.length) warn.push("Aucune organisation Zendesk ne porte le tag " + code + ".");

    // Tickets non pris en charge dont l'organisation fait partie du groupe client
    const idsOrgs = new Set(orgs.map((o: any) => String(o.id)));
    const parOrg = nonPris.filter((t) => t.organization_id && idsOrgs.has(String(t.organization_id)));

    // Fusion sans doublon, puis double contrôle : sans agent, New ou Open, groupes N1, N2 ou CE
    const parId = new Map<string, any>();
    for (const t of [...parTag, ...parOrg]) parId.set(String(t.id), t);
    const tickets = [...parId.values()].filter((t) =>
      !t.assignee_id && ["new", "open"].includes(t.status) && String(t.group_id) in tdb_GROUPES);

    const libelleStatut: Record<string, string> = {};
    for (const s of statutsPerso) libelleStatut[String(s.id)] = s.libelle;
    const nomsOrgs: Record<string, string> = {};
    for (const o of orgs) nomsOrgs[String(o.id)] = o.nom;
    const manquantes = tickets.map((t) => t.organization_id).filter((id) => id && !(String(id) in nomsOrgs));
    const [users, autresOrgs] = await Promise.all([
      tdb_noms(base, "users", tickets.map((t) => t.requester_id), warn),
      tdb_noms(base, "organizations", manquantes, warn),
    ]);

    const liste = tickets.map((t) => ({
      ...tdb_ticket(base, t, champs, users, { ...nomsOrgs, ...autresOrgs }, groupes),
      statut_perso_id: t.custom_status_id ?? null,
      statut_perso: t.custom_status_id != null ? libelleStatut[String(t.custom_status_id)] || "" : "",
    })).sort((a, b) => String(a.cree_le).localeCompare(String(b.cree_le)));

    // Nombre de tickets retenus trouvés par chaque méthode (un ticket peut être trouvé par les deux)
    const retenus = new Set(tickets.map((t) => String(t.id)));
    const ids = (l: any[]) => new Set(l.map((t) => String(t.id)).filter((id) => retenus.has(id)));
    return reply({
      groupe: code,
      nom_client: tdb_nomClient(code, orgs.map((o: any) => o.nom)),
      organisations: orgs,
      sources: { par_tag: ids(parTag).size, par_organisation: ids(parOrg).size, total: liste.length },
      tickets: liste,
      avertissements: warn.length ? warn : undefined,
    });
  } catch (e) {
    return reply({ erreur: String((e as Error).message || e), avertissements: warn.length ? warn : undefined }, 502);
  }
}

// ===================== Action « prio » (module Z-Prio du tableau de bord) : LECTURE SEULE =====================
// { action: "prio" }
//   → tickets challenge (tag ticket_challenge) SANS AGENT, New ou Open, groupes N1, N2 et CE, pris dans la même liste
//     que l'action « client » (gardée 1 minute en mémoire), avec pour chacun :
//     prio_depuis = date de l'ajout du tag ticket_challenge, lue dans l'historique du ticket (audits) :
//     la dernière fois que le tag a été ajouté (à la création ou plus tard).
//   Cette date ne change pas : elle est cherchée 1. dans la mémoire de la fonction (30 min), 2. dans la table Supabase
//   public.prio_dates (ticket_id, prio_depuis), 3. sinon dans l'historique Zendesk, puis enregistrée dans la table.
//   Chaque historique n'est donc lu qu'une fois. Si la table n'existe pas ou n'est pas accessible, la fonction marche
//   quand même (mémoire seulement) et le signale dans les avertissements.
//   Limite assumée : si un ticket perd le tag puis le retrouve, la table garde la première date.
//   { tickets: [... mêmes champs que « client » + prio_depuis ], nouveaux_24h, sources_dates: { memoire, table, historique } }
const tdb_TAG_PRIO = "ticket_challenge";
const tdb_MEMOIRE_PRIO = 30 * 60 * 1000;
const tdb_MAX_HISTORIQUES = 150; // historiques lus au plus par appel (les autres : date inconnue)
const tdb_prioCache = new Map<string, { until: number; date: string | null }>();

// ----- Table Supabase public.prio_dates (ticket_id bigint, prio_depuis timestamptz), lue et écrite par cette fonction seule -----
// Clé de service fournie automatiquement par Supabase aux fonctions (personne n'a à la saisir). La table a la RLS activée
// sans aucune règle : ni le site ni les comptes utilisateurs n'y ont accès, seule cette clé passe.
function tdb_entetesBase(): Record<string, string> | null {
  const cle = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  return cle ? { apikey: cle, Authorization: "Bearer " + cle, "Content-Type": "application/json" } : null;
}
async function tdb_lireDatesPrio(ids: string[]): Promise<Record<string, string>> {
  const h = tdb_entetesBase();
  if (!h) throw new Error("clé de service Supabase absente");
  const out: Record<string, string> = {};
  for (let i = 0; i < ids.length; i += 100) {
    const r = await fetch(Deno.env.get("SUPABASE_URL") + "/rest/v1/prio_dates?select=ticket_id,prio_depuis&ticket_id=in.(" +
      ids.slice(i, i + 100).join(",") + ")", { headers: h });
    if (!r.ok) throw new Error("table prio_dates : " + r.status + " " + (await r.text()).slice(0, 200));
    for (const x of await r.json()) out[String(x.ticket_id)] = x.prio_depuis;
  }
  return out;
}
async function tdb_ecrireDatesPrio(lignes: { ticket_id: number; prio_depuis: string }[]) {
  const h = tdb_entetesBase();
  if (!h || !lignes.length) return;
  const r = await fetch(Deno.env.get("SUPABASE_URL") + "/rest/v1/prio_dates?on_conflict=ticket_id", {
    method: "POST", headers: { ...h, Prefer: "resolution=merge-duplicates,return=minimal" }, body: JSON.stringify(lignes),
  });
  if (!r.ok) throw new Error("table prio_dates : " + r.status + " " + (await r.text()).slice(0, 200));
}

const tdb_aLeTag = (v: unknown) => (Array.isArray(v) ? v : String(v ?? "").split(/\s+/)).includes(tdb_TAG_PRIO);

// Date de la dernière mise en prioritaire d'un ticket : dernier événement de son historique où le tag apparaît
// (création avec le tag, ou modification des tags qui l'ajoute)
async function tdb_datePrio(base: string, id: string): Promise<string | null> {
  let date: string | null = null, next: string | null = "/api/v2/tickets/" + id + "/audits.json?page[size]=100", pages = 0;
  while (next && pages++ < 10) {
    const j = await lectureGet(base, next);
    for (const a of j.audits || []) {
      for (const ev of a.events || []) {
        if (ev.field_name !== "tags") continue;
        const avant = ev.type === "Create" ? false : tdb_aLeTag(ev.previous_value);
        if (tdb_aLeTag(ev.value) && !avant) date = a.created_at; // ajout du tag (on garde le plus récent)
      }
    }
    next = tdb_suivante(base, j);
  }
  tdb_prioCache.set(id, { until: Date.now() + tdb_MEMOIRE_PRIO, date });
  return date;
}

async function actionPrio(base: string): Promise<Response> {
  const warn: string[] = [];
  try {
    const [nonPris, champs, groupes, statutsPerso] = await Promise.all([
      tdb_nonPris(base, warn), tdb_champs(base, warn), tdb_nomsGroupes(base, warn), tdb_statutsPerso(base, warn),
    ]);
    const tickets = nonPris.filter((t) => (t.tags || []).includes(tdb_TAG_PRIO) &&
      !t.assignee_id && ["new", "open"].includes(t.status) && String(t.group_id) in tdb_GROUPES);

    // Dates de mise en prioritaire : 1. mémoire, 2. table prio_dates, 3. historique Zendesk (puis enregistrée)
    const dates: Record<string, string | null> = {};
    const sources = { memoire: 0, table: 0, historique: 0 };
    let manquants: string[] = [];
    for (const t of tickets) {
      const id = String(t.id), c = tdb_prioCache.get(id);
      if (c && Date.now() < c.until && c.date) { dates[id] = c.date; sources.memoire++; } else manquants.push(id);
    }
    if (manquants.length) {
      try {
        const lus = await tdb_lireDatesPrio(manquants);
        for (const [id, d] of Object.entries(lus)) {
          dates[id] = d; sources.table++;
          tdb_prioCache.set(id, { until: Date.now() + tdb_MEMOIRE_PRIO, date: d });
        }
        manquants = manquants.filter((id) => !(id in lus));
      } catch (e) {
        warn.push("Dates de mise en prioritaire non lues dans Supabase (" + String((e as Error).message || e) +
          ") : historiques Zendesk relus. Créer la table prio_dates (voir CLAUDE.md).");
      }
    }
    // Historiques : 5 à la fois, plafonnés ; un échec laisse la date inconnue (et sera retenté au prochain appel)
    const aLire = manquants.slice(0, tdb_MAX_HISTORIQUES);
    if (manquants.length > tdb_MAX_HISTORIQUES) warn.push("Plus de " + tdb_MAX_HISTORIQUES + " historiques à lire : les autres le seront au prochain chargement.");
    let echecs = 0;
    const nouvelles: { ticket_id: number; prio_depuis: string }[] = [];
    for (let i = 0; i < aLire.length; i += 5) {
      await Promise.all(aLire.slice(i, i + 5).map(async (id) => {
        try {
          const d = await tdb_datePrio(base, id);
          dates[id] = d; sources.historique++;
          tdb_prioCache.set(id, { until: Date.now() + tdb_MEMOIRE_PRIO, date: d });
          if (d) nouvelles.push({ ticket_id: Number(id), prio_depuis: d });
        } catch (_e) { echecs++; dates[id] = null; }
      }));
    }
    if (echecs) warn.push("Historique non lu pour " + echecs + " ticket(s) : date de mise en prioritaire inconnue.");
    try { await tdb_ecrireDatesPrio(nouvelles); }
    catch (e) { warn.push("Dates non enregistrées dans Supabase : " + String((e as Error).message || e)); }

    const libelleStatut: Record<string, string> = {};
    for (const s of statutsPerso) libelleStatut[String(s.id)] = s.libelle;
    const [users, orgs] = await Promise.all([
      tdb_noms(base, "users", tickets.map((t) => t.requester_id), warn),
      tdb_noms(base, "organizations", tickets.map((t) => t.organization_id), warn),
    ]);
    const liste = tickets.map((t) => ({
      ...tdb_ticket(base, t, champs, users, orgs, groupes),
      statut_perso_id: t.custom_status_id ?? null,
      statut_perso: t.custom_status_id != null ? libelleStatut[String(t.custom_status_id)] || "" : "",
      prio_depuis: dates[String(t.id)] ?? null,
    })).sort((a, b) => String(b.prio_depuis || "").localeCompare(String(a.prio_depuis || "")));
    const limite = Date.now() - tdb_JOUR;
    return reply({
      tickets: liste,
      nouveaux_24h: liste.filter((t) => t.prio_depuis && Date.parse(t.prio_depuis) >= limite).length,
      sources_dates: sources,
      avertissements: warn.length ? warn : undefined,
    });
  } catch (e) {
    return reply({ erreur: String((e as Error).message || e), avertissements: warn.length ? warn : undefined }, 502);
  }
}
