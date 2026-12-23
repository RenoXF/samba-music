import fs from "fs";
import path from "path";
import { config } from "../config";
import { db } from "../db";
import type { Track } from "../types";

export interface CategoryDef {
  folder: string;
  playlistName: string;
  description: string;
}

export const CATEGORIES: Record<string, CategoryDef> = {
  "Old & Nostalgia": {
    folder: "Old",
    playlistName: "Old & Nostalgia",
    description: "Lagu lawas & nostalgia klasik 70an–90an Barat dan Indonesia",
  },
  "Dangdut & Koplo": {
    folder: "Dangdut",
    playlistName: "Dangdut & Koplo",
    description: "Dangdut, Koplo, Pop Jawa & Campursari",
  },
  "Pop Indonesia": {
    folder: "Pop",
    playlistName: "Pop Indonesia",
    description: "Pop Indonesia hits 2000an hingga terbaru",
  },
  "Slow Rock Malaysia": {
    folder: "Malaysia",
    playlistName: "Slow Rock Malaysia",
    description: "Koleksi Slow Rock & Pop Melayu Malaysia",
  },
  "Indie & Alternative": {
    folder: "Indie",
    playlistName: "Indie & Alternative",
    description: "Musik Indie, Folk & Alternative Indonesia",
  },
  "Rock Indonesia": {
    folder: "Rock",
    playlistName: "Rock Indonesia",
    description: "Rock & Band Legendaris Indonesia",
  },
  "Pop Barat": {
    folder: "Barat",
    playlistName: "Pop Barat",
    description: "Pop, R&B, EDM & International Modern",
  },
  "Timur & Viral": {
    folder: "Timur & Viral",
    playlistName: "Timur & Viral",
    description: "Lagu Indonesia Timur, Hip-Hop & Viral",
  },
  Religi: {
    folder: "Religi",
    playlistName: "Religi",
    description: "Lagu Religi & Islami",
  },
  Lainnya: {
    folder: "Lainnya",
    playlistName: "Lainnya",
    description: "Audio lainnya & rekaman",
  },
};

export function cleanJunkText(raw: string): string {
  let s = String(raw || "");
  // Strip accidental double extensions like .mp3.tmp or .tmp before ext
  s = s.replace(/\.(mp3|m4a|flac|wav|ogg)\.tmp$/i, "");
  s = s.replace(/\.tmp$/i, "");
  // Remove trailing YouTube 11-char video id suffixes like "_6k7EuWyvMtk"
  s = s.replace(/_[A-Za-z0-9_-]{11}$/, "");
  // Remove leading download-site prefixes
  s = s.replace(
    /^\s*(?:y2mate\.com|\d*\s*x2download\.app|x2download\.com|downloadlagu\w*\.[a-z]+|download|snaptube|ssyoutube|savefrom\.net)\s*[-–—_:]+\s*/i,
    ""
  );
  // Remove trailing _ Official ... / | Official ... / _ Lirik ...
  s = s.replace(
    /\s*[_|]\s*(official\s*(4k\s*|hd\s*)?(remastered\s*)?(music\s*|musik\s*)?(video|audio|lyric\s*video|live\s*music|mv)|lirik\s*lagu|lyrics?\s*video|lyrics?|hd|4k).*$/i,
    ""
  );
  // Remove parenthetical/bracketed bitrate & copy numbers like (128 kbps), (320kbps), [192 kbps], (1)
  s = s.replace(/\s*[\(\[\{]\s*\d{2,4}\s*k?bps\s*[\)\]\}]/gi, "");
  s = s.replace(/\s*[\(\[\{]\s*1\s*[\)\]\}](?=\s*$)/g, "");
  // Remove parenthetical/bracketed lyrics/official/audio/video/hd tags (standalone or combined)
  s = s.replace(
    /\s*[\(\[\{]\s*(?:(?:official|music|musik|lyric|lyrics|lirik|fan|hd|hq|4k|full|live|audio|video|mv|m\/v|visualizer|clip|only|karaoke|ncs\s*release|remastered(?:\s*\d{4})?|prod\.?[^)\]\}]*)\s*)+[\)\]\}]/gi,
    ""
  );
  // Remove trailing standalone spam/lyrics suffixes & music emojis
  s = s.replace(
    /\s+(?:OFFICIAL\s+(?:4K\s+|HD\s+)?(?:REMASTERED\s+)?(?:MUSIC\s+|MUSIK\s+)?(?:VIDEO|LIVE\s+MUSIC|AUDIO|MV|LIRIK)(?:\s+EPISODE\s*\d+)?|ANEKA\s+SAFARI|JOOX\s+ORIGINAL|DC\s+MUSIK|Musical\s+Series\s+Eps\s*\d+|Rumah\s+Lirik\s+Lagu\s+Indonesia|Lirik\s+Lagu|Lyrics?\s*Video|Lyrics|Lirik)\b.*$/i,
    ""
  );
  s = s.replace(/\s+(?:HD|4K|Official)\s*$/i, "");
  // Remove trailing " - Official ..."
  s = s.replace(/\s*-\s*(official\s*(music\s*)?(video|audio|lyric\s*video|mv)|lyrics?|lirik\s*lagu)\s*$/i, "");
  // Remove hashtag promo tags like #SYMPHONESIA ...
  s = s.replace(/\s+#\S+.*$/i, "");
  // Remove stray musical note emojis
  s = s.replace(/[🎵🎶🎧🔥✨]+/g, "");
  // Remove dangling copy number (1) again if uncovered after removing bitrate
  s = s.replace(/\s*[\(\[\{]\s*1\s*[\)\]\}](?=\s*$)/g, "");
  // Sanitize invalid filename chars
  s = s.replace(/[<>:"|?*\x00-\x1f/\\]/g, " ");
  // Collapse whitespace
  s = s.replace(/\s{2,}/g, " ").trim();
  s = s.replace(/^[\s\-_|]+|[\s\-_|]+$/g, "").trim();
  return s;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildMatcher(keywords: string[]): RegExp {
  return new RegExp(keywords.map((k) => `\\b${escapeRe(k)}\\b`).join("|"), "i");
}

const RE_NON_SONG = buildMatcher([
  "viki gaje", "whatsapp audio", "backsound", "sound-effect", "voicemod", "sssst", "bakso-kontol",
]);

const RE_RELIGI = buildMatcher([
  "maher zain", "sabyan", "nissa sabyan", "opick", "haddad alwi", "ai khodijah",
  "habib syech", "veve zulfikar", "gus azmi", "sholawat", "shalawat", "murottal",
  "ramadhan", "ya habibal", "allahumma", "iqro",
]);

const RE_DANGDUT = buildMatcher([
  "silvy kumalasari", "denny caknan", "guyon waton", "guyonwaton", "ndarboy genk", "ndarboy",
  "ndx a.k.a", "ndx aka", "shinta arsinta", "difarina indra", "adella", "aftershine",
  "happy asmara", "royal music", "dinda teratu", "dike sabrina", "masdddho", "diva hani",
  "caca lolita", "seruni vela", "arry harmoko", "ajeng febria", "sasya arkhisna",
  "woro widowati", "yeni inka", "sadewok", "niken salindry", "gildcoustic", "gilga sahid",
  "omwawes", "lavora", "erlyn suzan", "safira inema", "nayla fardila", "risang gotho",
  "arya galih", "club dangdut", "om. himawan", "om himawan", "revansa", "alvi ananta",
  "abah lala", "ngatmombilung", "hendra kumbara", "delva", "fendik adella", "ronald dewa",
  "chelsya reta", "jasun marju", "koncomesra", "sonata", "simpatik music", "vefita",
  "irama musik", "aneka safari", "dc musik", "via vallen", "nella kharisma", "vita alvia",
  "jihan audy", "tasya rosmala", "lala widy", "syahiba saufa", "esa risty", "damara de",
  "didi kempot", "rhoma irama", "elvy sukaesih", "rita sugiarto", "evie tamala", "mansyur s",
  "meggy z", "imam s arifin", "caca handika", "ine sinthya", "iis dahlia", "ayu ting ting",
  "siti badriah", "cita citata", "zaskia gotik", "inul daratista", "dewi perssik",
  "lesti", "king nassar", "koplo", "dangdut", "campursari", "pallapa", "monata", "sagita",
  "ageng music", "om adella", "cantika davinca", "adinda rahma", "ojie ahmad", "zedo maskara",
  "niaa elnia", "mabes balker", "pendhoza", "losskita", "feel koplo", "shinta gisul",
  "dista ananda", "cekap semanten", "bukit berbunga", "la tasya", "aryan saputra",
  "raiso ngapusi", "vadesta", "leda lede",
  "cundamani", "klebus", "satru", "widodari", "ojo dibandingke", "rungkad", "kalih welasku",
  "sanes", "bojo loro", "lungamu ninggal kenangan", "rasah nyangkem", "full senyum sayang",
  "kebacut nyaman", "dumes", "wirang", "kalah weton", "pengarepan", "modal percoyo",
  "pacar lima langkah", "koyo jogja istimewa", "menepi", "apa kabar mantan", "nemen",
  "ginio", "pingal", "mendung tanpo udan", "kartonyono", "los dol", "sugeng dalu",
  "stasiun balapan", "pamer bojo", "cidro", "banyu langit", "layang kangen", "joko tingkir",
  "ojo nangis", "dalan liyane", "iso tanpo kowe", "teteg ati", "taman jurug", "sigar",
  "lamunan", "sekedar bertanya", "kembang wangi", "raiso dadi siji", "wong sepele",
]);

const RE_MALAYSIA = buildMatcher([
  "iklim", "slam", "spring", "screen", "ukays", "u.k's", "exists", "the new boyz", "new boyz",
  "siti nurhaliza", "lestari", "search", "stings", "spin", "saleem", "spoon", "ug14",
  "axl", "wings", "rahmat", "samudera", "ekamatra", "nash", "siti nordiana", "achik",
  "xpdc", "dato hattan", "hattan", "damasutra", "mamat", "bella astillah", "sarah suhairi",
  "amy search", "jamal abdillah", "zamani", "febians", "bumiputra rockers", "khalifah",
  "projector band", "floor 88", "haqiem rusli", "thomas arya", "ipank", "arief",
  "maulana wijaya", "elsa pitaloka", "suara hati seorang kekasih", "lovehunters",
  "buih jadi permadani", "sheila majid", "fauziah latiff", "ziana zain", "anuar zain",
  "dato' sri", "dato sri", "amir ukays", "sultan", "fotograf", "terra rossa", "scoin",
  "boboy", "tomok", "syura", "hafiz suip", "faizal tahir", "shila amzah", "khai bahar",
  "sufian suhaimi", "wany hasrita", "tajul", "baby shima", "ramalan ku benar belaka",
]);

const MALAYSIA_EXACT_ARTISTS = new Set([
  "eye", "mega", "ella", "iwan", "data", "arrow", "sonia", "success!", "success",
  "may", "scan", "kris", "umbrella", "u.k's",
]);

const RE_TIMUR_VIRAL = buildMatcher([
  "tenxi", "jemsii", "naykilla", "silet open up", "jacson seran", "juan reza",
  "diva aurel", "mikkyzia", "f4dli", "sundanis", "tabola bale", "near", "dian sorowea",
  "mace purba", "shine of black", "fresly nikijuluw", "vicky salamor", "toton caribo",
  "wizz baker", "justy aldrin", "kenz", "lucidrari", "alva gracia", "suisei", "kirohta",
  "blingoutkid", "akbar chalay", "mingse", "remix", "jedag", "phonk", "funkot",
]);

const RE_ROCK_INDO = buildMatcher([
  "dewa 19", "dewa19", "pas band", "boomerang", "padi", "padi reborn", "jamrud",
  "cokelat", "slank", "gigi", "netral", "ntrl", "superman is dead", "kotak",
  "j-rocks", "edane", "power metal", "god bless", "for revenge", "last child",
  "killing me inside", "tipe-x", "shaggydog", "endank soekamti", "d'masiv",
]);

const RE_INDIE = buildMatcher([
  "hindia", ".feast", "feast", "perunggu", "nadin amizah", "rumahsakit", "rumah sakit",
  "batas senja", "sal priadi", "pamungkas", "idgitaf", "maliq & d'essentials", "maliq",
  "efek rumah kaca", "barasuara", "the lantis", "lomba sihir", "feby putri", "donne maula",
  "souljah", "payung teduh", "fourtwnty", "fiersa besari", "danilla", "kunto aji",
  "ardhito pramono", "reality club", "the adams", "white shoes", "float", "dialog dini hari",
  "banda neira", "rara sekar", "nosstress", "jason ranti", "silampukau", "the sigit",
  "seringai", "mocca", "pure saturday", "naif", "the upstairs", "goodnight electric",
  "morfem", "the changcuters", "the panturas", "stars and rabbit", "senar senja",
  "soegi bornean", "amigdala", "juicy luicy", "adrian khalif", "dere", "teddy adhitya",
  "gangga", "ari lesmana", "eńau", "enau", "panji sakti", "pusakata", "coldiac",
  "bilal indrajaya", "drown confessional", "akbvr nayo",
  "untuk perempuan yang sedang di pelukan", "cinta melulu", "benci untuk mencinta",
  "tanah indah untuk para terabaikan", "sesi potret", "menikah itu mengobrol selamanya",
  "titik nadir", "egosentris", "duniawi", "foto kita blur",
]);

const RE_OLD = buildMatcher([
  "abba", "air supply", "michael learns to rock", "mltr", "backstreet boys", "roxette",
  "carpenters", "eric clapton", "bee gees", "michael bolton", "george benson",
  "whitney houston", "foreigner", "lionel richie", "lobo", "bryan adams", "peter cetera",
  "eagles", "brian mcknight", "stryper", "u2", "atlantic starr", "white lion", "celine dion",
  "céline dion", "richard marx", "christopher cross", "dionne warwick", "elton john",
  "stevie wonder", "gladys knight", "extreme", "cher", "surface", "david gates", "bread",
  "cliff richard", "dan seals", "england dan", "john ford coley", "randy vanwarmer",
  "anne murray", "glenn frey", "chrisye", "vina panduwinata", "scorpions", "queen",
  "bon jovi", "guns n' roses", "guns n roses", "metallica", "pink floyd", "beatles",
  "john lennon", "paul mccartney", "elvis presley", "frank sinatra", "nat king cole",
  "simon & garfunkel", "rod stewart", "phil collins", "genesis", "toto", "chicago",
  "journey", "reo speedwagon", "bonnie tyler", "cyndi lauper", "madonna", "michael jackson",
  "george michael", "wham", "modern talking", "westlife", "boyzone", "take that", "nsync",
  "savage garden", "mariah carey", "toni braxton", "boyz ii men", "all-4-one", "shania twain",
  "alanis morissette", "cranberries", "oasis", "nirvana", "a-ha", "tears for fears",
  "duran duran", "depeche mode", "pet shop boys", "ace of base", "spice girls", "m2m",
  "the corrs", "bangles", "barbra streisand", "kenny rogers", "dolly parton", "john denver",
  "don mclean", "cat stevens", "jim croce", "james taylor", "carole king", "billy joel",
  "bruce springsteen", "dire straits", "fleetwood mac", "creedence", "deep purple",
  "led zeppelin", "rolling stones", "aerosmith", "def leppard", "steelheart", "firehouse",
  "skid row", "mr. big", "mr big", "van halen", "bad english", "peabo bryson",
  "roberta flack", "luther vandross", "barry white", "marvin gaye", "bill withers",
  "al green", "otis redding", "sam cooke", "aretha franklin", "ray charles",
  "ebiet g. ade", "ebiet g ade", "iwan fals", "nike ardilla", "poppy mercury", "deddy dores",
  "broery marantika", "dewi yull", "panbers", "koes plus", "d'lloyd", "the mercys",
  "bimbo", "gombloh", "fariz rm", "dian piesesha", "betharia sonata", "nia daniaty",
  "ratih purwasih", "obbie messakh", "pance pondaag", "tommy j pisa", "christine panjaitan",
  "nicky astria", "kla project", "java jive", "matt goss", "barry manilow", "neil diamond",
  "tom jones", "paul anka", "bobby vinton", "skeeter davis", "patsy cline", "andy williams",
  "dean martin", "sheena easton", "olivia newton", "dan fogelberg", "chris de burgh",
  "leo sayer", "supertramp", "hall & oates", "tina turner", "sade", "tracy chapman",
  "sinead o'connor", "natalie imbruglia", "sixpence none the richer", "alias",
  "procol harum", "disini dibatas kota ini", "belinda carlisle", "kelompok 3 suara", "k3s",
  "baby i'm-a want you", "ocean deep", "make it with you", "thank you for the music",
  "starting over again", "just when i needed you most", "dancing queen", "yesterday once more",
  "mamma mia", "close to you", "take me now", "everything i own", "chiquitita",
  "you needed me", "the one you love", "it's sad to belong", "aubrey", "diary",
  "come what may", "spending my time", "tears in heaven", "shape of my heart",
  "voulez-vous", "money, money, money", "super trouper", "a whiter shade of pale",
  "quizas quizas quizas", "more than words can say", "angeleyes", "heaven is a place on earth",
]);

const RE_POP_INDO = buildMatcher([
  "sheila on 7", "yovie & nuno", "yovie widianto", "ari lasso", "astrid", "lyodra",
  "mahalini", "bernadya", "nadhif basalamah", "raim laode", "aziz hedra", "rossa",
  "glenn fredly", "ghea indrawari", "virgoun", "ada band", "radja", "samsons", "drive",
  "budi doremi", "ziva magnolya", "tiara andini", "tulus", "judika", "afgan", "raisa",
  "yura yunita", "kerispatih", "nidji", "seventeen", "ifan seventeen", "letto",
  "kangen band", "geisha", "govinda", "peterpan", "noah", "ungu", "sammy simorangkir",
  "melly goeslaw", "base jam", "hivi", "meiska", "anggi marito", "tere", "piche kota",
  "mario g klau", "naura ayu", "anji", "kris dayanti", "krisdayanti", "titi dj",
  "andmesh", "rizky febian", "kahitna", "the rain", "merpati band", "audy", "andi rianto",
  "aruma", "sheryl sheinafia", "betrand putra onsu", "amanda caesa", "adzka",
  "farrel hilal", "aquarius musikindo", "rio febrian", "erwin gutawa", "janita gabriela",
  "putri sashi", "natasya sabella", "namira", "dominique adhadiaz", "al ghifari",
  "hengky januariz", "mindy sabrina", "tya subiakto", "januarta", "chaeroel", "roulette",
  "keisya levronka", "fabio asher", "salma salsabil", "rony parulian", "nyoman paul",
  "nabila taqiyyah", "mahen", "stevan pasaribu", "tri suaka", "zinidin zidan",
  "nabila maharani", "cakra khan", "marcell", "once mekel", "bunga citra lestari", "bcl",
  "isyana", "maudy ayunda", "vidi aldiano", "rendy pandugo", "marion jola", "brisia jodie",
  "arsy widianto", "anneth", "hanin dhiya", "fatin", "armada", "wali", "st12", "setia band",
  "repvblik", "hijau daun", "vagetoz", "jikustik", "naff", "phantom", "naomi ivo",
  "difki khalif", "prinsa mandagie", "angga candra", "garis temu", "alvin lapian",
  "grace kaitlin", "abbydzar", "fani rahmansyah", "kat roshan", "pilot", "alfina vianti",
  "winner", "azhardi", "keljo", "re:union", "re-union", "t2", "tasya kamila",
  "dodo zak", "indahkus", "jaz", "keabadian",
  "dua cincin", "sampai tutup usia", "seandainya", "sekecewa itu", "hal hebat",
  "satu mimpiku", "1000 tahun lamanya", "putri iklan", "labirin", "melawan restu",
  "akhirnya ku menemukanmu", "monokrom", "dahulu", "sepanjang hidupku", "manusia hebat",
  "kesaktianmu", "aku bukan jodohnya", "tak ingin usai", "bagaimana kalau aku tidak baik",
  "mungkin hari ini esok atau nanti", "pura pura lupa", "duri duri", "doaku untukmu sayang",
  "melamarmu", "denting", "selalu ada", "cinta tak mungkin berhenti", "kau tercipta bukan untukku",
  "janji putih", "disaat sendiri", "aku milikmu", "apa yang tak bisa", "sandiwara semu",
  "aku ikhlas", "top hits indonesia", "gak peka", "malu malu", "kuasamu",
]);

const RE_BARAT = buildMatcher([
  "coldplay", "billie eilish", "niki", "one direction", "katy perry", "bruno mars",
  "madison beer", "the 1975", "james arthur", "michael bublé", "michael buble",
  "martin garrix", "troye sivan", "david guetta", "yellow claw", "foster the people",
  "tame impala", "jennie", "justin bieber", "nicki minaj", "illenium", "jon bellion",
  "bad bunny", "william black", "cadmium", "taylor swift", "ed sheeran", "adele",
  "sam smith", "shawn mendes", "camila cabello", "dua lipa", "the weeknd", "ariana grande",
  "olivia rodrigo", "sabrina carpenter", "gracie abrams", "laufey", "clairo", "beabadoobee",
  "keshi", "joji", "rich brian", "stephanie poetri", "honne", "lany", "lauv",
  "jeremy zucker", "alec benjamin", "conan gray", "charlie puth", "maroon 5",
  "imagine dragons", "onerepublic", "linkin park", "green day", "my chemical romance",
  "fall out boy", "paramore", "avril lavigne", "john mayer", "jason mraz", "kodaline",
  "the script", "lewis capaldi", "calum scott", "dean lewis", "post malone", "drake",
  "travis scott", "kendrick lamar", "sza", "frank ocean", "daniel caesar", "giveon",
  "khalid", "benson boone", "teddy swims", "hozier", "arctic monkeys", "the neighbourhood",
  "cigarettes after sex", "lana del rey", "lorde", "harry styles", "zayn", "niall horan",
  "bts", "blackpink", "newjeans", "jungkook", "sb19", "alan walker", "marshmello",
  "avicii", "kygo", "chainsmokers", "calvin harris", "zedd", "skrillex", "ikson",
  "loving caliber", "lukas will", "besta bloom", "notyourwife", "yesterday cookies",
  "dopelyrics", "the radiostar", "ezgi erdoğan", "ezgi erdogan", "owl city", "kendis",
  "lalu carlos", "eminem", "dido", "netrum", "djo", "cash cash", "christina perri",
  "brook xiao", "luis fonsi", "daddy yankee", "henry moodie", "no na", "christian bautista",
  "mitis", "avenged sevenfold", "malcolm todd", "kpop demon hunters", "ruth b",
  "dominic fike", "noni",
  "birds of a feather", "wildflower", "location unknown", "die on this hill", "payphone",
  "price tag", "oceans & engines", "drunk text", "despacito", "fireflies", "faster car",
  "end of beginning", "ours to keep", "rollerblade", "dopamine", "puzzle piece", "paradise",
  "dandelions", "babydoll", "homesick",
]);

export function classifyTrack(t: Pick<Track, "artist" | "title" | "filename" | "year">): string {
  const artistLow = (t.artist || "").trim().toLowerCase();
  const titleLow = (t.title || "").trim().toLowerCase();
  const hay = `${t.artist || ""} ${t.title || ""} ${t.filename || ""}`;

  if (RE_NON_SONG.test(hay)) return "Lainnya";
  if (RE_RELIGI.test(hay)) return "Religi";
  if (artistLow === "titi dj") return "Pop Indonesia";
  if (artistLow === "dewa") return "Rock Indonesia";
  if (artistLow === "nano" || artistLow === "hello" || artistLow === "dia") return "Pop Indonesia";
  if (titleLow === "sos" || titleLow === "if" || titleLow === "cintaku") return "Old & Nostalgia";
  if (titleLow === "hal" || titleLow === "kuning") return "Indie & Alternative";
  if (titleLow === "tabu" || titleLow === "bahaya" || titleLow === "timur" || titleLow === "dia") return "Pop Indonesia";
  if (titleLow === "home" || titleLow === "umbrella" || titleLow === "you and i" || titleLow === "once in a lifetime") return "Pop Barat";
  if (titleLow.includes("you can't stop") || t.filename.includes("𝐏𝐥𝐚𝐲𝐥𝐢𝐬𝐭")) return "Pop Barat";

  if (RE_DANGDUT.test(hay)) return "Dangdut & Koplo";
  if (MALAYSIA_EXACT_ARTISTS.has(artistLow) || RE_MALAYSIA.test(hay)) return "Slow Rock Malaysia";
  if (RE_TIMUR_VIRAL.test(hay) || /\bdj\b/i.test(artistLow)) return "Timur & Viral";
  if (RE_ROCK_INDO.test(hay)) return "Rock Indonesia";
  if (RE_INDIE.test(hay)) return "Indie & Alternative";
  if (RE_OLD.test(hay)) return "Old & Nostalgia";
  if (RE_POP_INDO.test(hay)) return "Pop Indonesia";
  if (RE_BARAT.test(hay)) return "Pop Barat";

  if (t.year && t.year > 1950 && t.year <= 1999) return "Old & Nostalgia";

  const indoWords = /\b(aku|kamu|cinta|hati|rindu|sayang|kau|tak|tidak|bukan|jangan|karena|bila|saat|waktu|malam|pagi|senja|langit|hujan|air mata|luka|pergi|pulang|tinggal|hilang|kenangan|sendiri|sepi|bahagia|sedih|menangis|tersenyum|bersama|selamanya|sejati|setia|khianat|dusta|janji|mimpi|doa|tuhan|ibu|ayah|sahabat|teman|kekasih|mantan|jodoh|nikah|menikah|bintang|bulan|matahari|pelangi|bunga|mawar|melati|pantai|laut|gunung|jalan|jiwa|raga|rasa|nyaman|tenang|damai|indah|cantik|manis|pahit|sakit|sembuh|lelah|kuat|bertahan|berjuang|menyerah|ikhlas|sabar|maaf|terima kasih|selamat|untukmu|darimu|padamu|denganmu|tanpamu|seperti|bagaikan|bagai|hanya|cuma|masih|sudah|belum|pernah|selalu|takkan|mungkin|pasti|ingin|mau|bisa|harus|akan|telah|sedang|lagi|kembali|berakhir|usai|selesai|akhir|awal|baru|lama|dulu|kini|nanti|esok|kemarin)\b/i;
  if (indoWords.test(hay)) return "Pop Indonesia";

  const javaWords = /\b(kowe|tresno|ati|loro|ojo|wes|wis|dadi|ora|karo|tanpo|siji|telu|wong|cah|banyu|udan|mendung|dalan|lungo|mulih|bali|kangen|eling|lali|ngerti|roso|seneng|susah|nangis|ngguyu|mesem|kebacut|ambyar|cidro|weton|bojo|tatu|teles|garing|wengi|esuk|sore|awit|nganti|mergo|amargo|nanging|yen|nek|mugo|gusti)\b/i;
  if (javaWords.test(hay)) return "Dangdut & Koplo";

  const engWords = /\b(love|heart|you|your|me|my|mine|the|and|with|without|never|ever|always|forever|night|day|time|life|world|sky|stars|moon|sun|rain|tears|cry|smile|dream|hope|away|stay|leave|gone|back|home|alone|lonely|baby|girl|boy|man|woman|kiss|touch|hold|feel|know|want|need|miss|wish|wait|fall|falling|broken|hurt|pain|heal|strong|free|fly|run|walk|dance|sing|song|music|sweet|beautiful|happy|sad|good|bad|better|best|last|first|only|one|two|all|nothing|everything|something|someone|nobody|everybody|still|just|now|here|there|where|when|why|how|what|who|don't|can't|won't|i'm|you're|we're|it's|that's)\b/i;
  if (engWords.test(hay)) return "Pop Barat";

  return "Lainnya";
}

export function cleanTrackMetadata(t: Pick<Track, "artist" | "title" | "filename">): {
  title: string;
  artist: string;
  baseFilename: string;
} {
  const ext = path.extname(t.filename);
  const rawBase = path.basename(t.filename, ext);
  const cleanedBase = cleanJunkText(rawBase) || rawBase;

  let artist = (t.artist || "Unknown Artist").trim();
  let title = cleanJunkText(t.title || "") || cleanedBase;

  if (
    /^(unknown artist|youtube|y2mate\.com|download|downloadlagu\w*\.[a-z]+|\d*\s*x2download\.app|trendingtracks|dopelyrics|vhic playlist)$/i.test(
      artist
    ) ||
    artist.endsWith(" - Topic")
  ) {
    if (artist.endsWith(" - Topic")) {
      artist = artist.replace(/\s*-\s*Topic$/i, "").trim();
    } else {
      const dashIdx = cleanedBase.indexOf(" - ");
      if (dashIdx > 0) {
        artist = cleanedBase.slice(0, dashIdx).trim();
        title = cleanedBase.slice(dashIdx + 3).trim();
      } else {
        artist = "Unknown Artist";
        title = cleanedBase;
      }
    }
  }

  // If title itself contains "Artist - Song", split cleanly when artist is generic
  if (artist === "Unknown Artist" && title.includes(" - ")) {
    const idx = title.indexOf(" - ");
    const maybeArtist = title.slice(0, idx).trim();
    const maybeTitle = title.slice(idx + 3).trim();
    if (maybeArtist && maybeTitle) {
      artist = maybeArtist;
      title = maybeTitle;
    }
  }

  const safeBase = cleanedBase.slice(0, 160).trim() || rawBase;
  return {
    title: title || safeBase,
    artist: artist || "Unknown Artist",
    baseFilename: safeBase,
  };
}

/**
 * Clean metadata, move file into its detected Samba category folder,
 * and assign it to the matching Custom Playlist (and optional explicit playlist).
 */
export async function autoOrganizeSingleTrack(
  track: Track,
  options: {
    moveToCategoryFolder?: boolean;
    addToCategoryPlaylist?: boolean;
    targetPlaylistId?: number | null;
  } = {}
): Promise<{ track: Track; category: string; playlistName: string | null }> {
  const cleaned = cleanTrackMetadata(track);
  const category = classifyTrack({
    artist: cleaned.artist,
    title: cleaned.title,
    filename: track.filename,
    year: track.year,
  });
  const catDef = CATEGORIES[category] || CATEGORIES["Lainnya"]!;

  let currentTrack = track;
  let nextFilename = track.filename;
  let nextRelPath = track.file_path;
  let nextFolder = track.folder;
  let nextMtimeMs = track.mtime_ms;

  if (options.moveToCategoryFolder !== false) {
    const ext = path.extname(track.filename);
    const targetFolder = catDef.folder;
    const oldFull = path.resolve(config.musicDir, track.file_path);

    if (fs.existsSync(oldFull)) {
      let candidateName = `${cleaned.baseFilename}${ext}`;
      let candidateRel = `${targetFolder}/${candidateName}`;
      let targetFull = path.resolve(config.musicDir, candidateRel);

      if (oldFull !== targetFull) {
        fs.mkdirSync(path.dirname(targetFull), { recursive: true });
        let n = 2;
        while (fs.existsSync(targetFull) && targetFull !== oldFull) {
          candidateName = `${cleaned.baseFilename} (${n})${ext}`;
          candidateRel = `${targetFolder}/${candidateName}`;
          targetFull = path.resolve(config.musicDir, candidateRel);
          n++;
        }
        try {
          fs.renameSync(oldFull, targetFull);
          nextFilename = candidateName;
          nextRelPath = candidateRel;
          nextFolder = targetFolder;
          nextMtimeMs = Math.floor(fs.statSync(targetFull).mtimeMs);
        } catch (err) {
          console.warn("[Organizer] Failed moving file:", err);
        }
      }
    }
  }

  const updated = await db.updateTrackMeta(track.id, {
    title: cleaned.title,
    artist: cleaned.artist,
    album: track.album,
    filename: nextFilename,
    file_path: nextRelPath,
    folder: nextFolder,
    mtime_ms: nextMtimeMs,
  });
  if (updated) currentTrack = updated;

  let assignedPlaylistName: string | null = null;

  if (options.addToCategoryPlaylist !== false && category !== "Lainnya") {
    const existingPlaylists = await db.getAllPlaylists();
    let pl = existingPlaylists.find((p) => p.name.toLowerCase() === catDef.playlistName.toLowerCase());
    if (!pl) {
      pl = await db.createPlaylist(catDef.playlistName, catDef.description);
    }
    await db.addTrackToPlaylist(pl.id, currentTrack.id);
    assignedPlaylistName = pl.name;
  }

  if (options.targetPlaylistId && Number.isFinite(options.targetPlaylistId)) {
    const targetPl = await db.getPlaylistById(options.targetPlaylistId);
    if (targetPl) {
      await db.addTrackToPlaylist(targetPl.id, currentTrack.id);
      assignedPlaylistName = targetPl.name;
    }
  }

  return { track: currentTrack, category, playlistName: assignedPlaylistName };
}
