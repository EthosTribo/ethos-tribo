# Pagamento antecipado por Pix

## Configuração

1. Aplique `supabase/011_early_payment_proofs.sql` depois das migrations anteriores, depois `supabase/012_waitlist_reservations.sql`, `supabase/013_fix_payment_proof_registration_reference.sql`, `supabase/014_multiple_payment_proof_files.sql`, `supabase/015_event_notes_images.sql` e `supabase/016_payment_proof_upload_limits.sql` no projeto Supabase de desenvolvimento. Após validar, aplique as mesmas migrations em produção. A 011 cria o bucket privado e as tabelas de pagamento; a 012 ativa a prioridade da fila e a oferta/reserva transacional de vagas; a 013 corrige a referência de inscrição no envio do comprovante; a 014 permite anexos adicionais mantendo o registro principal existente; a 015 adiciona observações e fotos aos eventos; a 016 aumenta o limite de comprovantes.
2. No ambiente do servidor, configure `SUPABASE_URL`, `SUPABASE_SECRET_KEY` e `SUPABASE_ANON_KEY`. Nunca exponha a chave secret no navegador. A chave anon é pública; a API a fornece apenas na resposta autenticada que inicia um envio direto ao bucket privado.
3. O frontend não precisa de variáveis `VITE_SUPABASE_*`: a chave anon é obtida da API durante a criação do envio, eliminando a dependência dos valores Supabase no build estático do site.
4. Configure `CRON_SECRET` no ambiente Vercel para autenticar a tarefa diária de limpeza de comprovantes.
5. Entre como Owner e preencha WhatsApp, chave Pix padrão, nome e cidade do recebedor nas configurações de pagamento. A chave padrão vem pré-preenchida na criação do evento e pode ser trocada por uma chave específica. Eventos pagos não podem ser publicados sem os dados válidos do recebedor e uma chave Pix.

Se a API retornar `permission denied for table payment_reservations` (ou outra tabela `payment_*`), execute novamente a migration `011_early_payment_proofs.sql` no SQL Editor do mesmo projeto Supabase configurado na Vercel e reaplique, em ordem, as migrations `012` a `016`. A migration concede ao `service_role` acesso às tabelas privadas que o backend usa; apenas salvar a alteração no repositório não atualiza os privilégios do banco. Reexecutar apenas a `011` depois das migrations mais novas restaura limites antigos de comprovantes e precisa ser seguido pela `016`.

## Prazos e regras

Os valores iniciais são 10 minutos para concluir o envio de uma vaga reservada, 90 dias de retenção do comprovante e 72 horas para reenviar um comprovante recusado. O Owner pode ajustar os padrões; cada evento pode ter valores próprios editáveis na criação ou edição.

Em eventos pagos, novas pessoas não reservam diretamente enquanto houver fila: entram no fim. Quando há vagas, o sistema oferece cada uma à primeira pessoa elegível da fila, que vê no evento a ação para aceitar e iniciar o pagamento. A reserva aceita usa o prazo configurado no evento (padrão inicial de 10 minutos); sem comprovante dentro do prazo, a reserva expira e a próxima pessoa elegível recebe a oferta. Depois do envio do comprovante, a inscrição ocupa a vaga enquanto o organizador analisa o pagamento. Para eventos gratuitos, a promoção continua automática e respeita a ordem FIFO.

Reservas e entradas na fila usam o identificador da conta autenticada e são serializadas por ocorrência no banco. Repetir uma solicitação retorna a inscrição/reserva/upload existente. Organizadores podem iniciar uma reserva manualmente; passar à frente de pessoas elegíveis exige confirmação explícita e gera auditoria. Também podem cancelar uma reserva, o que libera a vaga para a fila, ou alterar a posição de alguém. Reordenar recalcula as ofertas ainda não aceitas e registra a alteração no histórico.

Uma inscrição pode receber de 1 a 3 comprovantes (10 MB por arquivo, 30 MB no total), em JPG, PNG, WEBP ou PDF. O comprovante principal continua no registro `payment_proofs` existente; os anexos adicionais ficam vinculados a esse registro, compartilham seu estado de aprovação e permanecem no bucket privado. Reenvios após recusa substituem o conjunto anterior sem apagar o histórico principal.

A migration 012 preserva os registros existentes. Se encontrar uma reserva ativa e uma inscrição pendente da mesma conta no mesmo evento, associa a reserva à inscrição e mantém os dois registros, registrando a reconciliação no histórico. Sobreposições de reservas com inscrições já pagas são registradas para revisão, sem cancelamento automático. Para verificar casos pendentes após a migration:

```sql
select pr.id as reservation_id, r.id as registration_id,
       r.situation, r.payment, pr.status, pr.expires_at
from public.payment_reservations pr
join public.registrations r
  on r.occurrence_id = pr.occurrence_id and r.person_id = pr.person_id
where pr.status = 'active' and pr.registration_id is null;
```

Arquivos aceitos: JPG, PNG, WEBP e PDF, com até 10 MB por arquivo e 30 MB por envio. O bucket é privado; organizadores recebem links temporários para análise. A limpeza diária remove arquivos vencidos conforme a retenção configurada. O tamanho máximo configurado no bucket não altera o plano nem gera cobrança por si só; o uso efetivo de armazenamento e de transferência continua sujeito às cotas do projeto.

Fotos de eventos são opcionais (JPG, PNG ou WEBP, até 5 MB), guardadas no bucket público `event-images` e apresentadas em formato retrato nos detalhes. Observações do evento têm limite de 500 caracteres. O aumento do tamanho máximo dos comprovantes não envia os arquivos pelo servidor da aplicação: o navegador faz upload direto ao Storage usando um link assinado.

## Validação antes de produção

- Rode `npm test` e `npm run build`.
- Em um banco Supabase/PostgreSQL descartável com as migrations aplicadas até a 016, execute `supabase/tests/012_waitlist_reservations.sql`; o script valida prioridade, oferta individual, idempotência, expiração, retomada do próximo da fila e envio de comprovantes único/múltiplo, e termina com rollback.
- No Preview, confira uma inscrição paga concluída, uma reserva expirada, um evento lotado e a lista de espera gratuita.
- Envie um comprovante válido e tente arquivos acima do limite ou com extensão/MIME incompatível.
- Confirme um comprovante como admin; recuse outro com motivo e confira o reenvio dentro do prazo e o bloqueio após o prazo.
- Confira a oferta e aceitação da vaga pela primeira pessoa elegível, o prazo de pagamento, a expiração e a passagem à próxima pessoa.
- Confira a reserva manual/cancelamento por organizador e a confirmação explícita/auditoria ao passar à frente na fila.
- Confira o acesso do Owner às configurações e a exibição/cópia da chave Pix do evento.
- Crie/edite um evento com observações e foto, confira a exibição no detalhe e remova/substitua a foto.
- Verifique a execução da tarefa Vercel `/api/internal/payment-proof-cleanup` após configurar `CRON_SECRET`.

Não aplique a migration em produção antes de validar o SQL, as policies e o fluxo de Storage em um projeto de desenvolvimento.
