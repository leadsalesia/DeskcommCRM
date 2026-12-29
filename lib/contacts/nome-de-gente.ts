/**
 * PC-113 — o nome que está no contato é nome de GENTE?
 *
 * O nome do perfil do WhatsApp é o que a pessoa quis escrever: "Aline", mas
 * também "Deus no comando", "lindona", ".", uma loja ou um emoji. Antes de a IA
 * perguntar "Posso te chamar de Aline?", alguém tem de decidir se aquilo é um
 * nome. Quem decide é este arquivo, e não o modelo: regra escrita no prompt o
 * modelo às vezes não cumpre, e "Posso te chamar de Lindona?" é o tipo de erro
 * que a pessoa não esquece.
 *
 * A regra é conservadora: devolve o PRIMEIRO NOME quando ele está na lista de
 * nomes do censo e nada no resto do texto levanta dúvida; em qualquer outro
 * caso devolve `null`, e a IA pergunta o nome como sempre perguntou. Errar para
 * o lado do `null` custa uma pergunta; errar para o outro constrange.
 *
 * Puro: sem banco e sem `node:*`.
 */
import { PRIMEIROS_NOMES_DO_CENSO } from "@/lib/contacts/primeiros-nomes-do-censo";

/** Vêm antes do nome e não fazem parte dele: "Dra. Aline" → "Aline". */
const TRATAMENTOS = new Set(
  "dr dra doutor doutora doc prof profa professor professora sr sra dona".split(" "),
);

/**
 * Estão na lista do censo, mas num perfil costumam ser outra coisa: elogio,
 * palavra solta, lugar, apelido curto ou sobrenome sozinho.
 */
const NAO_CONFIRMAR = new Set(
  // elogio, fé, natureza e palavra solta
  (
    "alma alta amada amado amador amando angel anjo arcanjo aura beta bela bendita bendito boa branca brisa " +
    "claro constante cristal cristo delicia deus deusa eden esperanca estrela feliz filha filho flor " +
    "generosa generoso genesis gentil genuina genuino graciosa jeova jesus job justa justo juvenil lady linda " +
    "lindo lirio lis livramento lua luz maravilha mel modesta modesto morena moreno nativa nativo neto nice " +
    "pacifico paz pedra piedade preta preto primo princesa pureza rainha rock rude rubi salmo santa santo selva " +
    "senhor senhora sereia serena sereno serio sirio sol vida vita vitoriosa " +
    // palavra de frase ou erro de coleta do censo
    "aparecia analise caiu caros das dos edit era este gerado ido ide job nao parecida padre panela pastor pastora " +
    "quem rasa said sem sonha tecla trafico vale vasco water " +
    "alfa delta diva divina divino divo domingo elite fca fco felicidade gema irma jesu jota julho junho laudo leao " +
    "lion macia midia mona natal pulo querem " +
    // lugar
    "america argentina brasil brasilia cairo florenca france grecia holanda india indiana irlanda islandia italia " +
    "petrolina romenia siria teresina uberlandia " +
    // apelido curto que não diz o nome
    "lili nana " +
    // sobrenome sozinho
    "aguiar albuquerque alencar almeida alves alvim amaral amorim andrade antunes aquino araujo assis avelar avila " +
    "azevedo barbosa barros bastos batista belchior bezerra bonfim borges braga brandao brito bueno campos cardoso " +
    "carmo carvalho castro cavalcante cavalcanti chagas chaves coelho cordeiro correa correia costa cruz cunha dias " +
    "diniz duarte farias fernandes ferreira figueiredo fonseca franca franco freitas furtado garcia gomes goncalves " +
    "gonzaga guedes guimaraes leal leite lima lira lopes lucena macedo macena maciel magalhaes maia marinho marques " +
    "martins medeiros meireles melo mendes menezes mesquita miranda monteiro moraes morais moreira mota moura " +
    "nascimento neves nogueira norton nunes oliva oliveira pacheco paiva penha pereira pessoa pinheiro pinto pires " +
    "queiroz ramalho ramos rangel reis resende rezende ribeiro rocha rodrigues romano romero rosario sales sampaio " +
    "santana santos severo silva silveira siqueira soares solano sousa souza tavares teixeira teles torres trindade " +
    "vargas vasconcelos vaz viana vidal vieira xavier"
  ).split(" "),
);

/** No meio do texto, dizem que aquilo é frase, família, fé ou negócio, e não o nome de uma pessoa. */
const LEVANTAM_DUVIDA = new Set(
  // frase, família e fé
  (
    "a ao com cristo deus eu em fiel mae mamae me meu meus minha minhas mim na nas no " +
    "nos nossa nosso o os pai papai para por pra que sempre sem senhor so sou te tia tio tudo voce vovo " +
    "amor amo anjo fe gratidao casal familia noiva noivo esposa esposo chegou chegando garantida certa " +
    // homenagem: o nome é de quem morreu, não de quem escreve
    "saudade saudades eterna eternas eternamente eterno eternos memoria memoriam luto " +
    // negócio e profissão
    "academia acai acessorios advocacia advogada advogado advogados agencia artesanato assessoria atacado atelie " +
    "atendimento barbearia beauty bijuterias boleria bolos bolsas boutique brecho buffet cabeleireira cabeleireiro " +
    "calcados cilios clinica closet contabil informatica joalheria lingerie perfumes pizza transportadora unhas " +
    "veiculos " +
    "comercial comercio confeccoes confeitaria construcoes construtora consultora consultoria contabilidade " +
    "corretor corretora cosmeticos decoracoes delivery design digital distribuidora doces doceria engenharia " +
    "estetica estudio eventos farmacia festas fitness floricultura foto fotografia fotos grafica hair imobiliaria " +
    "imoveis imports importados joias lanchonete lanches loja lojas ltda makeup manicure marketing marmitas " +
    "massoterapia materiais mecanica modas moda moveis nail nails odontologia oficial oficina otica papelaria " +
    "personalizados pet pizzaria pratas presentes producoes representacoes restaurante salao salgados saude seguros " +
    "semijoias servicos shop sobrancelhas sports store studio suporte transportes turismo utilidades variedades " +
    "vendas viagens " +
    // rótulo de sistema
    "cliente contato grupo lead teste whatsapp"
  ).split(" "),
);

/** Um coração ou anel ENTRE duas palavras ("Ana ❤ Beto") é casal. Nas pontas, é enfeite. */
const CASAL =
  /[\p{L}\p{N}][^\p{L}\p{N}]*[\u2661\u2665\u2763\u2764\u{1F48D}\u{1F48F}\u{1F491}\u{1F493}-\u{1F49F}\u{1F5A4}\u{1F90D}\u{1F90E}\u{1F9E1}\u{1FA75}-\u{1FA77}][^\p{L}\p{N}]*[\p{L}\p{N}]/u;
/** Cruz e pomba: homenagem a quem morreu. */
const HOMENAGEM = /[\u2020\u271D\u{1F54A}]/u;
/** Letra riscada ou sublinhada por caractere combinante ("A̶l̶i̶n̶e̶"). */
const RISCADO = /[\u0332\u0335\u0336]/;
/** "Lindaaa", "aiiii": ninguém escreve o próprio nome assim. */
const LETRA_ESTICADA = /(\p{L})\1\1/iu;

/** Quem digita sem acento um nome que só existe com acento. */
const COM_ACENTO: Record<string, string> = { joao: "João", jose: "José" };

/** Um texto maior que isso é frase ou descrição, não nome. */
const MAX_PALAVRAS = 6;

const semAcento = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
/** "laianne" e "laiane" são o mesmo nome: letra dobrada conta uma vez, dos dois lados. */
const semDobra = (s: string) => s.replace(/(.)\1+/gu, "$1");

let conhecidos: ReadonlySet<string> | null = null;
/** Montada na primeira pergunta, uma vez por processo. */
function nomesConhecidos(): ReadonlySet<string> {
  conhecidos ??= new Set(
    PRIMEIROS_NOMES_DO_CENSO.trim()
      .split(/\s+/)
      .filter((n) => !NAO_CONFIRMAR.has(n))
      .map(semDobra),
  );
  return conhecidos;
}

/**
 * O primeiro nome, pronto para "Posso te chamar de …?", ou `null` na dúvida.
 *
 * `null` nunca é erro: é "pergunte como a pessoa se chama".
 */
export function primeiroNomeDeGente(bruto: string | null | undefined): string | null {
  // NFKC: letra enfeitada (𝓐𝓵𝓲𝓷𝓮) vira letra comum antes de qualquer leitura.
  const texto = (bruto ?? "").normalize("NFKC");
  // "Ana & Beto", "Ana + Beto", "Ana/Beto", "Ana ❤ Beto": de quem é o aparelho?
  if (/[&+/]/.test(texto) || CASAL.test(texto)) return null;
  if (HOMENAGEM.test(texto) || RISCADO.test(texto) || LETRA_ESTICADA.test(texto)) return null;

  const palavras = texto.match(/[\p{L}\p{N}_@][\p{L}\p{M}\p{N}_@]*/gu) ?? [];
  while (palavras.length > 0 && TRATAMENTOS.has(semAcento(palavras[0]!))) palavras.shift();
  const [primeira, ...resto] = palavras;
  if (!primeira || palavras.length > MAX_PALAVRAS) return null;

  // Nome de usuário ("aline_33", "aline33"): não é como a pessoa se apresenta.
  if (!/^[\p{L}\p{M}]+$/u.test(primeira)) return null;
  const chave = semAcento(primeira);
  if (chave.length < 3 || NAO_CONFIRMAR.has(chave) || NAO_CONFIRMAR.has(semDobra(chave)))
    return null;
  if (!nomesConhecidos().has(semDobra(chave))) return null;

  const comum = resto.map(semAcento);
  if (LEVANTAM_DUVIDA.has(chave) || comum.some((p) => LEVANTAM_DUVIDA.has(p))) return null;
  // "Aline 2", "Aline 24h": número é rótulo de quem salvou, ou de negócio.
  if (comum.some((p) => /^\p{N}/u.test(p))) return null;
  // "de Jesus" é sobrenome comum; "Jesus" solto é fé.
  if (comum.some((p, i) => p === "jesus" && comum[i - 1] !== "de")) return null;
  // "Ana e Beto". O "e" sobrando no fim ("Ana Cruz E") é sobrenome cortado.
  if (comum.some((p, i) => p === "e" && i < comum.length - 1)) return null;

  if (COM_ACENTO[chave]) return COM_ACENTO[chave];
  const letras = [...primeira.normalize("NFC").toLowerCase()];
  return letras[0]!.toUpperCase() + letras.slice(1).join("");
}
