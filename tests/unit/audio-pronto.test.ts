import { describe, expect, it } from "vitest";

import { corpoDoEnvio } from "@/lib/agent-engine/edge/crm/send-message";
import { SEQ_DO_DIALOGO_DA_PLATAFORMA } from "@/lib/agent-engine/edge/crm/seq-do-dialogo";
import { TOKENS_POR_CARACTERE, custoDaGravacaoCentavos, tokensDaGravacao } from "@/lib/voz/cobranca";
import { configAudioPronto } from "@/lib/voz/config";
import { ErroDaElevenLabs, gerarFala, listarVozes } from "@/lib/voz/elevenlabs";
import { hashDaFrase, normalizarFrase } from "@/lib/voz/frase";
import { argumentosDaConversao } from "@/lib/voz/nota-de-voz";
import { JOBS_COM_AUDIO_PRONTO, SEQ_BASE_DO_AUDIO, bolhaPodeVirarAudio } from "@/lib/voz/no-turno";
import { caminhoDaFala, caminhoNaConversa } from "@/lib/voz/servidor";
import { isMediaPathOwnedBy } from "@/lib/messaging/media/upload-validation";

/**
 * PC-084 — áudio pronto da IA. Nenhuma chamada real à ElevenLabs nem ffmpeg:
 * o `fetch` é dublê e a conversão só confere os argumentos.
 */

const ORG = "11111111-1111-4111-8111-111111111111";
const CONVERSA = "22222222-2222-4222-8222-222222222222";

describe("a chave da organização", () => {
  it("nasce desligada: ausente, inválida ou qualquer coisa que não seja ligado:true", () => {
    expect(configAudioPronto(undefined).ligado).toBe(false);
    expect(configAudioPronto({}).ligado).toBe(false);
    expect(configAudioPronto({ audio_pronto: { ligado: "sim" } }).ligado).toBe(false);
    expect(configAudioPronto({ audio_pronto: { ligado: true, extra: 1 } }).ligado).toBe(false);
    expect(configAudioPronto({ audio_pronto: { ligado: true } }).ligado).toBe(true);
  });
});

describe("a identidade da frase", () => {
  it("ignora espaços, quebras de linha e maiúsculas", () => {
    expect(hashDaFrase("Oi, tudo certo?  Eu sou a Alice.")).toBe(hashDaFrase(" oi, tudo certo?\nEU sou a Alice. "));
    expect(normalizarFrase("  A  B\n c ")).toBe("a b c");
  });

  it("pontuação, acento e nome contam: frases diferentes nunca trocam de áudio", () => {
    expect(hashDaFrase("Oi, Ana!")).not.toBe(hashDaFrase("Oi Ana"));
    expect(hashDaFrase("Oi, Beatriz!")).not.toBe(hashDaFrase("Oi, Beatris!"));
    expect(hashDaFrase("você")).not.toBe(hashDaFrase("voce"));
  });
});

describe("o turno", () => {
  const bolha = { tenantId: ORG, conversationId: CONVERSA, seq: 1, body: "Oi" };

  it("só texto livre do modelo vira áudio", () => {
    expect(bolhaPodeVirarAudio(bolha)).toBe(true);
    expect(bolhaPodeVirarAudio({ ...bolha, template: { name: "x" } })).toBe(false);
    expect(bolhaPodeVirarAudio({ ...bolha, media: { storagePath: "x", mime: "image/png" } })).toBe(false);
    expect(bolhaPodeVirarAudio({ ...bolha, body: "  " })).toBe(false);
    // O aviso de escalação (seq 0) e o diálogo da plataforma (101) não viram áudio.
    expect(bolhaPodeVirarAudio({ ...bolha, seq: 0 })).toBe(false);
    expect(bolhaPodeVirarAudio({ ...bolha, seq: SEQ_DO_DIALOGO_DA_PLATAFORMA })).toBe(false);
  });

  it("só o turno de atendimento manda áudio: follow-up e resposta aprovada saem só em texto", () => {
    expect(JOBS_COM_AUDIO_PRONTO).toContain("inbound_turn");
    expect(JOBS_COM_AUDIO_PRONTO).not.toContain("followup_turn");
    expect(JOBS_COM_AUDIO_PRONTO).not.toContain("approved_reply");
    expect(JOBS_COM_AUDIO_PRONTO).not.toContain("transactional_delivery");
  });

  it("o seq do áudio fica acima do diálogo da plataforma e cabe no smallint do ledger", () => {
    expect(SEQ_BASE_DO_AUDIO + 1).toBeGreaterThan(SEQ_DO_DIALOGO_DA_PLATAFORMA);
    expect(SEQ_BASE_DO_AUDIO + 99).toBeLessThan(32_767);
  });

  it("a cópia na conversa é aceita pelo envio; o original não", () => {
    expect(isMediaPathOwnedBy(caminhoNaConversa(ORG, CONVERSA, "a".repeat(64), "1734480000000"), ORG, CONVERSA)).toBe(true);
    expect(isMediaPathOwnedBy(caminhoDaFala(ORG, "a".repeat(64)), ORG, CONVERSA)).toBe(false);
  });

  it("o corpo do envio leva a fala como áudio (nota de voz) e a foto segue como imagem", () => {
    const base = { tenantId: ORG, leadId: null, jobId: "j", seq: 1001, conversationId: CONVERSA, body: "" };
    const audio = corpoDoEnvio(
      { ...base, media: { storagePath: "p", mime: "audio/ogg;codecs=opus", type: "audio" } },
      "k",
    ) as { type: string; body?: string };
    expect(audio.type).toBe("audio");
    expect(audio.body).toBeUndefined();
    const foto = corpoDoEnvio({ ...base, media: { storagePath: "p", mime: "image/png" } }, "k") as { type: string };
    expect(foto.type).toBe("image");
  });
});

describe("a ElevenLabs", () => {
  it("a chave vai no cabeçalho, nunca na URL, e a fala sai em MP3", async () => {
    let url = "";
    let headers: Record<string, string> = {};
    let corpo = "";
    const buscar = (async (u: string, init: RequestInit) => {
      url = u;
      headers = init.headers as Record<string, string>;
      corpo = String(init.body);
      return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
    }) as unknown as typeof fetch;
    const mp3 = await gerarFala({ chave: "sk_segredo", voiceId: "abc123", modelId: "eleven_multilingual_v2", texto: "Oi" }, buscar);
    expect(mp3.length).toBe(3);
    expect(url).not.toContain("sk_segredo");
    expect(url).toContain("/v1/text-to-speech/abc123");
    expect(headers["xi-api-key"]).toBe("sk_segredo");
    expect(JSON.parse(corpo)).toEqual({ text: "Oi", model_id: "eleven_multilingual_v2" });
  });

  it("conta sem crédito e chave recusada têm motivos diferentes", async () => {
    const resposta = (status: number, texto: string) =>
      (async () => new Response(texto, { status })) as unknown as typeof fetch;
    await expect(listarVozes("k", resposta(401, '{"detail":{"status":"invalid_api_key"}}'))).rejects.toMatchObject({
      codigo: "chave_recusada",
    });
    await expect(
      gerarFala({ chave: "k", voiceId: "v", modelId: "m", texto: "t" }, resposta(401, '{"detail":{"status":"quota_exceeded"}}')),
    ).rejects.toBeInstanceOf(ErroDaElevenLabs);
    await expect(
      gerarFala({ chave: "k", voiceId: "v", modelId: "m", texto: "t" }, resposta(401, "quota_exceeded")),
    ).rejects.toMatchObject({ codigo: "sem_credito" });
  });

  it("lista só vozes com id e nome", async () => {
    const buscar = (async () =>
      Response.json({
        voices: [
          { voice_id: "a", name: "Ana", category: "premade", labels: { gender: "female", language: "pt" } },
          { name: "sem id" },
        ],
      })) as unknown as typeof fetch;
    expect(await listarVozes("k", buscar)).toEqual([
      { voice_id: "a", nome: "Ana", categoria: "premade", idioma: "pt", genero: "female", amostra_url: null },
    ]);
  });
});

describe("a nota de voz", () => {
  it("converte para opus mono, o formato que o WhatsApp aceita como nota de voz", () => {
    const a = argumentosDaConversao("e.mp3", "s.ogg");
    expect(a).toContain("libopus");
    expect(a.join(" ")).toContain("-ac 1");
    expect(a.at(-1)).toBe("s.ogg");
  });
});

describe("a cobrança da gravação (decisão de 18/12)", () => {
  it("1.000 caracteres = 280 mil tokens da franquia e US$ 0,10 de custo (margem de 100%)", () => {
    expect(TOKENS_POR_CARACTERE).toBe(280);
    expect(tokensDaGravacao(1000)).toBe(280_000);
    expect(custoDaGravacaoCentavos(1000)).toBeCloseTo(10);
    expect(tokensDaGravacao(-5)).toBe(0);
  });
});

describe("PC-089 — ajustes da voz, efeito de celular e áudio sem nome", () => {
  it("o vocativo sai e o resto da frase fica igual", async () => {
    const { textoSemNome } = await import("@/lib/voz/frase");
    expect(textoSemNome("Prazer em falar com você, João! Para eu entender o seu caso: tudo bem?")).toBe(
      "Prazer em falar com você! Para eu entender o seu caso: tudo bem?",
    );
    expect(textoSemNome("Prazer em falar com você, Ana Paula!")).toBe("Prazer em falar com você!");
    expect(textoSemNome("Prazer em falar com você!")).toBeNull();
    // Vírgula seguida de palavra minúscula não é nome.
    expect(textoSemNome("Oi, tudo bem? Meu nome é Alice.")).toBeNull();
  });

  it("ajuste nulo não vai à ElevenLabs; o v3 recebe a estabilidade num dos três pontos", async () => {
    const { corpoDaFala } = await import("@/lib/voz/elevenlabs");
    const base = { chave: "x", voiceId: "v", texto: "Oi" };
    expect(corpoDaFala({ ...base, modelId: "eleven_v3" })).toEqual({ text: "Oi", model_id: "eleven_v3" });
    expect(
      corpoDaFala({
        ...base,
        modelId: "eleven_v3",
        ajustes: { estabilidade: 0.35, similaridade: 0.75, estilo: null, idioma: "pt" },
      }),
    ).toEqual({
      text: "Oi",
      model_id: "eleven_v3",
      voice_settings: { stability: 0.5, similarity_boost: 0.75 },
      language_code: "pt",
    });
    // O Multilingual v2 recusa language_code: não vai.
    const v2 = corpoDaFala({
      ...base,
      modelId: "eleven_multilingual_v2",
      ajustes: { estabilidade: 0.35, similaridade: null, estilo: 0.1, idioma: "pt" },
    });
    expect(v2).toEqual({
      text: "Oi",
      model_id: "eleven_multilingual_v2",
      voice_settings: { stability: 0.35, style: 0.1 },
    });
  });

  it("o efeito de celular entra só quando ligado", () => {
    expect(argumentosDaConversao("e", "s.ogg")).not.toContain("-filter_complex");
    const com = argumentosDaConversao("e", "s.ogg", true);
    expect(com).toContain("-filter_complex");
    expect(com[com.indexOf("-map") + 1]).toBe("[saida]");
  });

  it("a chave sem_nome é opcional e nasce desligada", () => {
    expect(configAudioPronto({ audio_pronto: { ligado: true } }).sem_nome).toBeUndefined();
    expect(configAudioPronto({ audio_pronto: { ligado: true, sem_nome: true } }).sem_nome).toBe(true);
  });
});

describe("PC-090 — só o áudio e a vírgula antes do nome", () => {
  it("a busca acha a fala gravada sem a vírgula do vocativo; as palavras ficam iguais", async () => {
    const { textoSemVirgulaNoNome } = await import("@/lib/voz/frase");
    expect(textoSemVirgulaNoNome("Prazer em falar com você, Ana! Para eu entender o seu caso?")).toBe(
      "Prazer em falar com você Ana! Para eu entender o seu caso?",
    );
    expect(textoSemVirgulaNoNome("Prazer em falar com você, Ana Paula!")).toBe("Prazer em falar com você Ana Paula!");
    expect(textoSemVirgulaNoNome("Prazer em falar com você Ana!")).toBeNull();
    // Vírgula seguida de palavra minúscula não é nome.
    expect(textoSemVirgulaNoNome("Oi, tudo bem? Meu nome é Alice.")).toBeNull();
    // A identidade da frase não muda: só a busca do turno tolera a vírgula.
    expect(hashDaFrase("Oi, Ana!")).not.toBe(hashDaFrase("Oi Ana!"));
  });

  it("a chave so_audio é opcional e nasce desligada", () => {
    expect(configAudioPronto({ audio_pronto: { ligado: true } }).so_audio).toBeUndefined();
    expect(configAudioPronto({ audio_pronto: { ligado: true, so_audio: true } }).so_audio).toBe(true);
  });

  it("no lugar do texto, a nota de voz guarda o corpo só no CRM", async () => {
    const { LEGENDA_SO_NO_CRM, legendaVaiAoCanal } = await import("@/lib/voz/legenda");
    const base = { tenantId: ORG, leadId: null, jobId: "j", seq: 2, conversationId: CONVERSA, body: "Oi Ana!" };
    const soAudio = corpoDoEnvio(
      { ...base, media: { storagePath: "p", mime: "audio/ogg;codecs=opus", type: "audio", legendaSoNoCrm: true } },
      "k",
    ) as { type: string; body?: string; metadata: Record<string, unknown> };
    expect(soAudio.type).toBe("audio");
    expect(soAudio.body).toBe("Oi Ana!");
    expect(soAudio.metadata[LEGENDA_SO_NO_CRM]).toBe(true);
    expect(legendaVaiAoCanal(soAudio.type, soAudio.metadata)).toBe(false);

    const antes = corpoDoEnvio(
      { ...base, body: "", media: { storagePath: "p", mime: "audio/ogg;codecs=opus", type: "audio" } },
      "k",
    ) as { metadata: Record<string, unknown> };
    expect(antes.metadata[LEGENDA_SO_NO_CRM]).toBeUndefined();

    // Só a nota de voz marcada perde a legenda: foto e áudio da equipe seguem iguais.
    expect(legendaVaiAoCanal("audio", {})).toBe(true);
    expect(legendaVaiAoCanal("image", { [LEGENDA_SO_NO_CRM]: true })).toBe(true);
    expect(legendaVaiAoCanal("audio", null)).toBe(true);
  });
});
