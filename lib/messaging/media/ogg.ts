/**
 * PC-075 — o arquivo É um OGG (o contêiner da nota de voz)? Decide pelos BYTES, não
 * pelo nome nem pelo tipo que o navegador declarou: todo arquivo OGG começa com a
 * página de captura "OggS". Um mp3 renomeado para .ogg é recusado aqui, antes de
 * chegar ao storage e virar um áudio que o canal não entrega como voz.
 */
const CAPTURA_OGG = [0x4f, 0x67, 0x67, 0x53]; // "OggS"

export function ehArquivoOgg(bytes: Uint8Array): boolean {
  if (bytes.length < CAPTURA_OGG.length) return false;
  return CAPTURA_OGG.every((b, i) => bytes[i] === b);
}
