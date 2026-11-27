# Pagamento antecipado por Pix

## Configuração

1. Aplique `supabase/011_early_payment_proofs.sql` depois das migrations anteriores no projeto Supabase de desenvolvimento e, após validar, no ambiente de produção. A migration cria o bucket privado `payment-proofs` e as tabelas, políticas e funções usadas pelo fluxo.
2. No servidor, configure `SUPABASE_URL` e `SUPABASE_SECRET_KEY`. Nunca exponha a chave secret no navegador.
3. Configure `VITE_SUPABASE_URL` e `VITE_SUPABASE_ANON_KEY` no ambiente de build do frontend. A chave anon é pública e é usada somente com as URLs de upload assinadas.
4. Configure `CRON_SECRET` no ambiente Vercel para autenticar a tarefa diária de limpeza de comprovantes.
5. Entre como Owner e preencha WhatsApp, chave Pix padrão, nome e cidade do recebedor nas configurações de pagamento. A chave padrão vem pré-preenchida na criação do evento e pode ser trocada por uma chave específica. Eventos pagos não podem ser publicados sem os dados válidos do recebedor e uma chave Pix.

## Prazos e regras

Os valores iniciais são 10 minutos para concluir o envio de uma vaga reservada, 90 dias de retenção do comprovante e 72 horas para reenviar um comprovante recusado. O Owner pode ajustar os padrões; cada evento pode ter valores próprios editáveis na criação ou edição.

Ao abrir um evento pago com vaga, a pessoa recebe uma reserva temporária. A inscrição é criada somente depois do envio válido do comprovante. Quando o evento está cheio, a lista de espera permanece gratuita. Inscrições existentes mantêm seus status; a pessoa promovida de uma lista de espera antiga pode enviar o comprovante pelo aviso em “Meus eventos”.

Arquivos aceitos: JPG, PNG, WEBP e PDF, com até 5 MB. O bucket é privado; organizadores recebem links temporários para análise. A limpeza diária remove arquivos vencidos conforme a retenção configurada.

## Validação antes de produção

- Rode `npm test` e `npm run build`.
- No Preview, confira uma inscrição paga concluída, uma reserva expirada, um evento lotado e a lista de espera gratuita.
- Envie um comprovante válido e tente arquivos acima do limite ou com extensão/MIME incompatível.
- Confirme um comprovante como admin; recuse outro com motivo e confira o reenvio dentro do prazo e o bloqueio após o prazo.
- Confira a promoção de uma inscrição antiga, o acesso do Owner às configurações e a geração de Pix Copia e Cola/QR Code.
- Verifique a execução da tarefa Vercel `/api/internal/payment-proof-cleanup` após configurar `CRON_SECRET`.

Não aplique a migration em produção antes de validar o SQL, as policies e o fluxo de Storage em um projeto de desenvolvimento.
