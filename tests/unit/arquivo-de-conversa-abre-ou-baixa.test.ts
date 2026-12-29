import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { abreNaTela, cabecalhosDoArquivo } from "@/lib/messaging/media/servir-arquivo";
import { conteudoConfere } from "@/lib/messaging/media/upload-validation";

const bytes = (...partes: (string | number[])[]) =>
  Uint8Array.from(partes.flatMap((p) => (typeof p === "string" ? [...p].map((c) => c.charCodeAt(0)) : p)));

describe("arquivo de conversa: abre na tela ou desce como download", () => {
  it.each([
    "image/jpeg", "image/png", "image/webp", "image/heic", "video/mp4", "application/mp4",
    "audio/ogg; codecs=opus", "application/pdf",
  ])("%s abre", (mime) => {
    expect(abreNaTela(mime)).toBe(true);
    expect(cabecalhosDoArquivo(mime)).toMatchObject({ "Content-Type": mime, "Content-Disposition": "inline" });
  });

  it.each([
    "image/svg+xml", "text/html", "text/html; charset=utf-8", "application/xhtml+xml", "text/xml",
    "text/plain", "application/zip", "multipart/related", "application/octet-stream", "", null, undefined,
    "audio/ogg\r\nX: y", "video/", "IMAGE/SVG+XML", "video/x+xml",
  ])("%s baixa, com tipo neutro", (mime) => {
    expect(abreNaTela(mime)).toBe(false);
    expect(cabecalhosDoArquivo(mime)).toEqual({
      "Content-Type": "application/octet-stream",
      "Content-Disposition": expect.stringMatching(/^attachment; filename="arquivo\.[a-z0-9]+"$/),
      "X-Content-Type-Options": "nosniff",
    });
  });

  it("as duas rotas que servem arquivo de conversa usam a mesma regra", () => {
    const mensagem = readFileSync("app/api/v1/messages/[id]/media/route.ts", "utf8");
    expect(mensagem).toContain("abreNaTela(msg.media_mime) ? undefined : { download: true }");
    expect(mensagem).toContain("...cabecalhosDoArquivo(media.mime)");
    const nota = readFileSync("app/api/v1/conversations/[id]/notes/[noteId]/media/route.ts", "utf8");
    expect(nota).toContain("abreNaTela(nota.media_mime) ? undefined : { download: true }");
  });
});

describe("o conteúdo do upload confere com o tipo declarado", () => {
  it.each<[string, string, Uint8Array]>([
    ["jpeg", "image/jpeg", bytes([0xff, 0xd8, 0xff, 0xe0])],
    ["png", "image/png", bytes([0x89], "PNG\r\n")],
    ["webp", "image/webp", bytes("RIFF", [1, 2, 3, 4], "WEBPVP8 ")],
    ["heic do iPhone", "image/heic", bytes([0, 0, 0, 24], "ftypheic")],
    ["pdf", "application/pdf", bytes("%PDF-1.7\n<?xpacket begin?>")],
    ["docx sem compressão", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", bytes("PK", [3, 4], "[Content_Types].xml<?xml version=\"1.0\"?>")],
    ["csv", "text/csv", bytes("<nome>;telefone")],
    ["xls exportado como tabela HTML", "application/vnd.ms-excel", bytes("<html><table>")],
    ["doc exportado como HTML", "application/msword", bytes("<html><body>")],
    ["áudio do navegador", "audio/webm;codecs=opus", bytes([0x1a, 0x45, 0xdf, 0xa3])],
  ])("aceita %s", (_n, mime, conteudo) => {
    expect(conteudoConfere(mime, conteudo)).toBe(true);
  });

  it.each<[string, string, Uint8Array]>([
    ["SVG", "image/svg+xml", bytes("<svg xmlns='x'><script/></svg>")],
    ["SVG dito PNG", "image/png", bytes("<svg/>")],
    ["página dita foto", "image/jpeg", bytes("<!doctype html><script>1</script>")],
    ["página dita PDF", "application/pdf", bytes("  \n<html><body>")],
    ["página com BOM dita vídeo", "video/mp4", bytes([0xef, 0xbb, 0xbf], "<html>")],
    ["página em UTF-16 dita áudio", "audio/ogg", bytes([0xff, 0xfe, 0x3c, 0x00, 0x68, 0x00])],
    ["página com comentário antes", "application/zip", bytes("<!-- a --><html>")],
  ])("recusa %s", (_n, mime, conteudo) => {
    expect(conteudoConfere(mime, conteudo)).toBe(false);
  });
});
