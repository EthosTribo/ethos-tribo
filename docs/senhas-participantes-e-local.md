# Senhas de participantes e referência do local

## Senhas de participantes

Cadastro, login e troca de senha de participantes aceitam a mesma senha literal: pelo menos 6 caracteres, não somente espaços, e até 72 bytes UTF-8. Letras, números, espaços e símbolos são permitidos; o frontend e a API não convertem nem removem caracteres. O limite em bytes mantém o comportamento inequívoco do bcrypt.

As senhas continuam armazenadas como hashes bcrypt na coluna `people.pin_hash`; o nome legado da coluna não representa o formato da credencial. Não é necessária migration. PINs existentes de seis dígitos continuam válidos como senhas, porque o texto enviado ainda é comparado com o mesmo hash. Para atualizar credenciais, participantes podem usar **Alterar senha** no perfil ou pedir a um organizador que redefina o acesso. A redefinição emite uma senha temporária e exige a escolha de uma nova no próximo acesso.

O fluxo de autenticação dos organizadores, que usa a senha do Supabase Auth, não foi alterado.

Ao executar o smoke test, defina `SMOKE_PERSON_PASSWORD` com a senha do participante de teste. Para compatibilidade com configurações locais existentes, `SMOKE_PERSON_PIN` ainda é aceito como alternativa.

## Referência do local

Eventos novos e atualizados precisam ter uma referência textual do local, com até 200 caracteres. O campo pode conter o endereço completo obtido no Google Maps ou uma referência útil de chegada. A API rejeita valores ausentes ou compostos apenas por espaços. O identificador opcional do Google Maps continua independente e mantém o link existente para abrir o local no Maps.
