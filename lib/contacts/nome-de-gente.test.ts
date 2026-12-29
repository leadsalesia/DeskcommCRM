/**
 * PC-113 — o nome do contato é nome de gente?
 *
 * Todos os nomes daqui são inventados. O erro caro é o de cima para baixo: a IA
 * perguntar "Posso te chamar de Lindona?". Por isso a lista do que NÃO passa é a
 * parte principal, e a do que passa prova que a regra não virou "nunca".
 */
import { describe, expect, it } from "vitest";

import { primeiroNomeDeGente } from "@/lib/contacts/nome-de-gente";

describe("primeiroNomeDeGente", () => {
  it.each([
    ["Aline", "Aline"],
    ["Aline Exemplo Souza", "Aline"],
    ["DÉBORA", "Débora"],
    ["beatriz 🌸", "Beatriz"],
    ["✨Bruna✨", "Bruna"],
    ["🌷Renata Exemplo🌷", "Renata"],
    ["Camila.", "Camila"],
    ["Lorena.B", "Lorena"],
    ["Dra. Luana Exemplo", "Luana"],
    ["Dona Marta", "Marta"],
    ["𝓙𝓾𝓵𝓲𝓪𝓷𝓪", "Juliana"],
    ["Karolliny", "Karolliny"],
    ["Joao da Silva Filho", "João"],
    ["Maria de Jesus", "Maria"],
    ["Clara", "Clara"],
    ["Rosa", "Rosa"],
    ["Ana Cruz E", "Ana"],
    ["Fernanda da Silva Alves de Freitas", "Fernanda"],
    ["❤️ Renata Exemplo ❤️", "Renata"],
    ["Bruna 💍", "Bruna"],
    ["Vitória", "Vitória"],
    ["Marco Antônio", "Marco"],
  ])("%s é nome: confirma %s", (perfil, esperado) => {
    expect(primeiroNomeDeGente(perfil)).toBe(esperado);
  });

  it.each([
    [null],
    [undefined],
    [""],
    ["."],
    ["..."],
    ["🥰"],
    ["❤️"],
    ["🐛🦋🦋"],
    ["lindona"],
    ["Lindona 💋"],
    ["Linda Flor"],
    ["princesa"],
    ["Deus conosco"],
    ["Deus no comando"],
    ["Deus é fiel"],
    ["Jesus te ama"],
    ["Só Deus"],
    ["Vitória em Cristo"],
    ["Glória a Deus"],
    ["Ana ama Jesus"],
    ["minha família meu tudo"],
    ["Cresça com cada desafio"],
    ["Mãe da Júlia"],
    ["Júlia mãe do Theo"],
    ["Renata Modas"],
    ["Aurora Turismo"],
    ["Consultora Marta"],
    ["Juliana - Exemplo Acessórios"],
    ["Contato do grupo"],
    ["Cliente Anonimizado #12"],
    ["Contato 5431"],
    ["Grupo 5"],
    ["Silva"],
    ["~ Ramos"],
    ["Índia 🪶"],
    ["Lili 🌷"],
    ["mah"],
    ["T. Marta"],
    ["marta33"],
    ["ana_beatriz"],
    ["nomeinventado3"],
    ["Ana e Beto"],
    ["Ana & Beto"],
    ["Bruna! Confeiteira, formada em Gastronomia, estudando Administração."],
    ["Renata/Beto"],
    ["Renata ❤️ Beto"],
    ["Renata💍Beto"],
    ["Renata 🩷 Beto"],
    ["Renata 2"],
    ["Renata 24h"],
    ["Renata 🕊️"],
    ["Renata ✝️"],
    ["Saudades eternas Renata"],
    ["Renata saudade eterna"],
    ["Renata em memória"],
    ["R\u0336e\u0336n\u0336a\u0336t\u0336a\u0336"],
    ["Renataaa"],
    ["Divina"],
    ["Diva"],
    ["Felicidade"],
    ["Leão"],
    ["Natal"],
    ["Irmã Exemplo"],
    ["Amor"],
    ["Pastora Exemplo"],
    ["Renata Unhas"],
    ["Renata Cílios"],
    ["Renata Informática"],
    ["Renata Açaí"],
    ["Renata chegou"],
  ])("%s não é nome certo: pergunta", (perfil) => {
    expect(primeiroNomeDeGente(perfil)).toBeNull();
  });
});
