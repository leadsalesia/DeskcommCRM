---
impacto: nada_mudou
secao: corrigido
titulo: A IA não fica mais presa quando o banco não termina de abrir uma conexão
---
Às vezes o banco de dados aceitava uma conexão nova e não terminava de abri-la. A IA ficava esperando sem limite, o atendimento parava, e o cliente só recebia a resposta cerca de 10 minutos depois, quando a fila desistia e começava de novo. Agora a conexão nova tem 15 segundos para abrir; passado esse tempo, o atendimento volta para a fila e é tentado de novo em seguida. A espera por uma vaga quando há muitos atendimentos ao mesmo tempo não muda. Nada a fazer na atualização.
