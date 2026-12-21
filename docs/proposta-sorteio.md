# Sorteio de submissões

## Utilização

A criação de semanas mantém-se inalterada. Por defeito, todos os membros sem restrição de participação podem submeter um filme. Na semana atual, durante as submissões, a administração pode escolher **Sorteio de submissões**. A janela lista os membros registados e assinala automaticamente quem tem uma restrição de participação; marca-se como indisponível qualquer outro membro que não possa submeter. A indisponibilidade não restringe o voto.

O botão **Efetuar sorteio** apresenta até cinco nomes. É possível repetir o sorteio ou cancelar a janela sem alterar as permissões. **Confirmar sorteio** pede uma confirmação adicional e ativa as restrições de submissão. O resultado confirmado não pode ser alterado ou repetido. Se já existirem filmes de membros fora da seleção, a confirmação é recusada sem apagar filmes. Se os membros, as restrições ou a rotação mudarem durante a revisão, é necessário repetir o sorteio.

A página da semana mostra os selecionados, os restantes elegíveis e os membros impedidos ou indisponíveis, sem divulgar os motivos das restrições. A seleção não altera as regras de voto. Um membro desbanido após a confirmação pode voltar a votar, mas não recebe automaticamente um lugar. Um selecionado posteriormente banido continua impedido de participar; não há reservas ou substituições automáticas.

## Algoritmo e rotação

A seleção usa os membros registados no momento do sorteio. Exclui os membros banidos ou marcados como indisponíveis. Dá prioridade a quem não foi selecionado em pelo menos duas oportunidades elegíveis, por maior número de oportunidades falhadas e com desempate aleatório. Preenche as vagas aleatoriamente com membros com sequência de submissões inferior a duas; se ainda faltarem vagas, escolhe sequências mais curtas, com desempate aleatório. Não existe limite máximo de sequência. Se houver menos de cinco elegíveis, são todos selecionados.

Os contadores começam em zero e só mudam na confirmação de um sorteio: um elegível não selecionado acumula uma falta e termina a sequência; um selecionado repõe as faltas e aumenta a sequência; um membro banido ou indisponível preserva as faltas e termina a sequência. Semanas normais, rascunhos e sorteios cancelados não afetam contadores. Assume-se que os selecionados submetem, sem penalização adicional por não o fazerem.

## Persistência e segurança

A migração Alembic `k1e2f3a4b5c6` acrescenta tabelas para resultados confirmados, fotografia de elegibilidade e contadores anteriores/posteriores, rotação e rascunhos. Os resultados incluem data e administrador. A confirmação usa uma transação e uma restrição de unicidade por semana; a semana e os membros são bloqueados na base de dados durante a confirmação em PostgreSQL. O backend verifica a seleção ao receber submissões; a restrição de participação continua a prevalecer. Uma semana com sorteio confirmado não pode ser apagada, para preservar a integridade da rotação.

Semanas, filmes, votos e membros históricos não são reescritos. A regra especial do primeiro voto continua limitada à semana 53; as semanas futuras não ficam sujeitas a essa regra. Em ambiente isolado, a partir de `backend`, executar `alembic upgrade head` com `DATABASE_URL` definido para a base de desenvolvimento. A reversão da migração do sorteio é `alembic downgrade j0d1e2f3a4b5` e remove todos os dados de sorteios: usar apenas em ambiente de teste ou com autorização e cópia de segurança. Não aplicar à produção sem aprovação explícita.

Em PostgreSQL, a migração ativa RLS nas quatro tabelas e revoga permissões de `PUBLIC`, `anon` e `authenticated` quando estas roles existem. A migração falha se uma role da API ainda herdar permissões. O backend precisa de uma role proprietária ou com `BYPASSRLS` e permissões nas tabelas e sequências. Para aplicação manual pelo SQL Editor do Supabase, usar `migracao-sorteio-supabase.sql`, que acrescenta validações de role e revisão.
