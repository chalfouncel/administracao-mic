# WhatsApp Locação — preview isolado

Não mesclar em main nem executar a migração/cron antes da validação financeira e da autorização explícita.
A implementação atual cobre emissão de cobrança, lembrete, baixa efetiva e cancelamento (este último requer aprovação Meta).
O card de cobrança é produzido pelo mesmo renderer do WhatsApp e arquivado isoladamente; não reutiliza o card de e-mail.
O preview não envia aos clientes nem modifica dados da Locação. A página whatsapp-preview.html demonstra o renderer real com dados fictícios.
Os modelos de repasse, condomínio, prestação sem saldo e consumo estão validados na central em testes, mas ainda precisam ser conectados aos eventos e cards da Locação.
Os SQLs de configurações, fila e cards são aditivos; não executar agendamento. Nenhuma operação do Asaas é iniciada pelo módulo WhatsApp.
