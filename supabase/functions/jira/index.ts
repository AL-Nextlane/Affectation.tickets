// Fonction Supabase « jira » : LECTURE SEULE, ne modifie rien dans Jira.
// - Corps vide {}                                  → test de connexion : compte Jira utilisé par la fonction
// - { email: "prenom.nom@…", nom?: "Prénom Nom" }  → bugs Jira dont cette personne est le rapporteur
//     + ouverts: true   → seulement les bugs non terminés
//     + jours: 180      → seulement les bugs créés depuis N jours (défaut : tous)
//   La personne est retrouvée dans Jira par son e-mail, puis par son nom si l'e-mail ne donne rien.
// Même requête que support-dashboard : type Bug, champs Produit (customfield_10136) et Client (customfield_10263).
//
// Secrets à créer dans Supabase (Edge Functions > Secrets) :
//   JIRA_DOMAIN   (ex. imawebgroup.atlassian.net)
//   JIRA_EMAIL    (e-mail du compte Atlassian qui a créé le jeton)
//   JIRA_TOKEN    (jeton API Atlassian, confidentiel)
// Test depuis le tableau de bord : en-tête « x-cle-admin » = clé secrète du projet.

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cle-admin",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const MAX = 300; // bugs renvoyés au plus

function reply(body: unknown, status = 200) {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" },
  });
}

// Utilisateur connecté au programme (membre de l'application), ou test du tableau de bord avec l'en-tête « x-cle-admin »
async function allowed(req: Request): Promise<boolean> {
  const url = Deno.env.get("SUPABASE_URL");
  const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  if (token) {
    const r = await fetch(url + "/auth/v1/user", {
      headers: { Authorization: "Bearer " + token, apikey: Deno.env.get("SUPABASE_ANON_KEY") || "" },
    });
    if (r.ok) {
      const m = await fetch(url + "/rest/v1/rpc/is_member", {
        method: "POST",
        headers: { Authorization: "Bearer " + token, apikey: Deno.env.get("SUPABASE_ANON_KEY") || "", "Content-Type": "application/json" },
        body: "{}",
      });
      if (m.ok && (await m.json().catch(() => false)) === true) return true;
    }
  }
  const key = (req.headers.get("x-cle-admin") || "").trim();
  if (!key) return false;
  const h: Record<string, string> = { apikey: key };
  if (key.startsWith("eyJ")) h.Authorization = "Bearer " + key;
  const a = await fetch(url + "/auth/v1/admin/users?per_page=1", { headers: h });
  return a.ok;
}

// Appel à Jira (authentification Basic e-mail + jeton) ; réessaie sur 429 (trop de requêtes), 3 fois au plus
async function jira(path: string, body?: unknown) {
  const domain = String(Deno.env.get("JIRA_DOMAIN") || "").replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  const auth = "Basic " + btoa(Deno.env.get("JIRA_EMAIL") + ":" + Deno.env.get("JIRA_TOKEN"));
  for (let i = 0; ; i++) {
    const r = await fetch("https://" + domain + path, {
      method: body ? "POST" : "GET",
      headers: { Authorization: auth, Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (r.status === 429 && i < 3) {
      await new Promise((res) => setTimeout(res, Math.min(Number(r.headers.get("Retry-After")) || 2 * (i + 1), 30) * 1000));
      continue;
    }
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error("Jira " + r.status + " sur " + path.split("?")[0] + " : " + (j.errorMessages?.[0] || j.message || JSON.stringify(j)));
    return j;
  }
}

const norm = (s: unknown) => String(s ?? "").trim().toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/\s+/g, " ");
// Valeur lisible d'un champ personnalisé (liste, liste multiple, texte)
const lisible = (v: any): string =>
  v == null ? "" : Array.isArray(v) ? v.map(lisible).filter(Boolean).join(", ") : typeof v === "object" ? String(v.value ?? v.name ?? v.displayName ?? "") : String(v);

// Retrouve la personne dans Jira : par e-mail d'abord, puis par nom
async function trouverPersonne(email: string, nom: string) {
  const essais: [string, string][] = [];
  if (email) essais.push(["email", email]);
  if (nom) essais.push(["nom", nom]);
  for (const [par, q] of essais) {
    const list: any[] = await jira("/rest/api/3/user/search?maxResults=20&query=" + encodeURIComponent(q));
    const humains = (Array.isArray(list) ? list : []).filter((u) => u.accountType === "atlassian" && u.active !== false);
    const exacts = humains.filter((u) => par === "email" ? norm(u.emailAddress) === norm(q) || humains.length === 1 : norm(u.displayName) === norm(q));
    if (exacts.length === 1) return { trouve: true, par, compte_id: exacts[0].accountId, nom: exacts[0].displayName };
    if (exacts.length > 1) return { trouve: false, raison: "plusieurs comptes Jira correspondent à « " + q + " »" };
  }
  return { trouve: false, raison: "aucun compte Jira trouvé pour " + [email, nom].filter(Boolean).join(" / ") };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return reply({ erreur: "Méthode non autorisée" }, 405);
  if (!(await allowed(req))) return reply({ erreur: "Non connecté" }, 401);
  if (!Deno.env.get("JIRA_DOMAIN") || !Deno.env.get("JIRA_EMAIL") || !Deno.env.get("JIRA_TOKEN")) {
    return reply({ erreur: "Secrets Jira manquants (JIRA_DOMAIN, JIRA_EMAIL, JIRA_TOKEN)" }, 500);
  }
  const body = await req.json().catch(() => ({}));
  const email = String(body.email || "").trim(), nom = String(body.nom || "").trim();

  try {
    // Test de connexion
    if (!email && !nom) {
      const me = await jira("/rest/api/3/myself");
      return reply({ connexion: { ok: true, compte: me.displayName, domaine: String(Deno.env.get("JIRA_DOMAIN")).replace(/^https?:\/\//, "").replace(/\/.*$/, "") } });
    }

    const p: any = await trouverPersonne(email, nom);
    if (!p.trouve) return reply({ personne: p, total: 0, bugs: [] });

    const cond = ["issuetype = Bug", "reporter = " + JSON.stringify(p.compte_id)];
    if (body.ouverts) cond.push("statusCategory != Done");
    const jours = Math.floor(Number(body.jours) || 0);
    if (jours > 0) cond.push("created >= -" + Math.min(jours, 3650) + "d");
    const jql = cond.join(" AND ") + " ORDER BY created DESC";
    const fields = ["summary", "status", "priority", "created", "updated", "assignee", "customfield_10136", "customfield_10263", "fixVersions", "versions"];

    const issues: any[] = [];
    let next: string | undefined;
    do {
      const j: any = await jira("/rest/api/3/search/jql", { jql, maxResults: 100, fields, ...(next ? { nextPageToken: next } : {}) });
      issues.push(...(j.issues || []));
      next = j.nextPageToken || undefined;
      if (!(j.issues || []).length) break;
    } while (next && issues.length < MAX);

    const domain = String(Deno.env.get("JIRA_DOMAIN")).replace(/^https?:\/\//, "").replace(/\/.*$/, "");
    const bugs = issues.slice(0, MAX).map((i) => {
      const f = i.fields || {};
      return {
        cle: i.key,
        resume: f.summary || "",
        statut: f.status?.name || "",
        etat: f.status?.statusCategory?.key || "", // new = à faire, indeterminate = en cours, done = terminé
        priorite: f.priority?.name || "",
        cree_le: f.created || "",
        maj_le: f.updated || "",
        assigne: f.assignee?.displayName || "",
        produit: lisible(f.customfield_10136),
        client: lisible(f.customfield_10263),
        version_corrective: lisible(f.fixVersions),
        version_affectee: lisible(f.versions), // champ « Version(s) affectée(s) » de Jira
        lien: "https://" + domain + "/browse/" + i.key,
      };
    });
    return reply({
      personne: p, jql, total: bugs.length, limite_atteinte: issues.length >= MAX || undefined,
      ouverts: bugs.filter((b) => b.etat !== "done").length, bugs,
    });
  } catch (e) {
    return reply({ erreur: String((e as Error).message || e) }, 502);
  }
});
