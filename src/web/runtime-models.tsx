import { Fragment, useState } from 'react';
import type { AgentId, AgentModel, FavoriteModel } from '../shared.ts';
import { Icon } from './icons.tsx';
import { t, tn } from './i18n.ts';
import { isFavoriteModel } from './agent-providers.ts';
import { formatModelDisplayName, formatModelSelectLabel, formatModelSlug, formatModelSource, rankModelPickerSearch, resolveModelShortName } from './model-search.ts';

// Faithful port of T3 ProviderModelsSection:
// - Grouped vertical rows: Favorites (with ↑/↓ reorder), All, Hidden from picker
// - Anti-jump heldPlacements: toggling a single row dims it in place until bulk toggle or remount
// - Inline filter bar, bulk Show all / Hide all, factual metadata tags (source, Fast mode)
export function RuntimeModels({ agent, models, connected, hidden = [], favorites = [], onHide, onToggleFavorite, onMoveFavorite, onRefresh, refreshing = false }: {
  agent?: AgentId; models: AgentModel[]; connected: boolean; hidden?: string[]; favorites?: readonly FavoriteModel[];
  onHide?: (hidden: string[]) => void; onToggleFavorite?: (modelId: string) => void;
  onMoveFavorite?: (modelId: string, direction: -1 | 1) => void;
  onRefresh?: () => void; refreshing?: boolean;
}) {
  const [query, setQuery] = useState('');
  // A row toggled on its own keeps its placement until a bulk toggle or remount regroups the list.
  const [heldPlacements, setHeldPlacements] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  const searching = Boolean(onHide && query.trim());
  const isStarred = (id: string) => Boolean(agent && isFavoriteModel(favorites, agent, id));
  const isHidden = (id: string) => hidden.includes(id);

  // Favorites that the provider no longer reports still appear so their star can be cleared.
  const reportedIds = new Set(models.map(model => model.id));
  const agentFavorites = agent ? favorites.filter(entry => entry.agent === agent && entry.model) : [];
  const unreportedFavorites: AgentModel[] = onHide
    ? agentFavorites
        .filter(entry => entry.model && !reportedIds.has(entry.model))
        .map(entry => ({ id: entry.model, name: formatModelSlug(entry.model), isDefault: false, efforts: [], defaultEffort: null }))
    : [];
  const listed = [...models, ...unreportedFavorites];

  const isPlacedHidden = (id: string) => heldPlacements.get(id) ?? isHidden(id);
  const favoriteOrder = new Map(agentFavorites.map((entry, idx) => [entry.model, idx]));
  const ordered = onHide && !searching
    ? [
        ...listed.filter(model => isStarred(model.id)).sort((a, b) => (favoriteOrder.get(a.id) ?? 0) - (favoriteOrder.get(b.id) ?? 0)),
        ...listed.filter(model => !isStarred(model.id) && !isPlacedHidden(model.id)),
        ...listed.filter(model => !isStarred(model.id) && isPlacedHidden(model.id)),
      ]
    : listed;

  const matches = searching
    ? rankModelPickerSearch(listed, query, model => {
        const displaySlug = formatModelSlug(model.id);
        const displayName = formatModelDisplayName(model);
        return {
          name: displayName,
          slug: displaySlug,
          shortName: agent ? resolveModelShortName({ name: displayName }, agent) : undefined,
          subProvider: formatModelSource(model, listed),
          driverKind: agent || '',
          providerDisplayName: agent || '',
          isFavorite: isStarred(model.id),
        };
      })
    : ordered;

  const hiddenCount = models.filter(model => isHidden(model.id)).length;
  const favoriteModels = ordered.filter(model => isStarred(model.id));
  const favoriteCount = favoriteModels.length;
  const matching = matches.filter(model => reportedIds.has(model.id)).map(model => model.id);
  const toggle = (id: string) => {
    setHeldPlacements(current => (current.has(id) ? current : new Map(current).set(id, isHidden(id))));
    onHide?.(isHidden(id) ? hidden.filter(item => item !== id) : [...hidden, id]);
  };
  const showAll = Boolean(onHide && connected && matching.some(id => isHidden(id)));
  const hideAll = Boolean(onHide && connected && matching.some(id => !isHidden(id)));

  const groupOf = (model: AgentModel): 'favorite' | 'visible' | 'hidden' =>
    isStarred(model.id) ? 'favorite' : isPlacedHidden(model.id) ? 'hidden' : 'visible';

  return <section className="runtime-agent-models" aria-label={t('Available models')}>
    <div className="runtime-models-head">
      <h5>
        {t('Available models')}
        {connected && models.length > 0 && <small>
          {hiddenCount ? t('{shown} of {total}', { shown: models.length - hiddenCount, total: models.length }) : models.length}
          {favoriteCount > 0 ? ` · ${tn(favoriteCount, '{n} favorite', '{n} favorites')}` : ''}
        </small>}
      </h5>
      {(showAll || hideAll || (connected && onRefresh)) && <div className="runtime-models-actions">
        {showAll && <button type="button" onClick={() => { setHeldPlacements(new Map()); onHide!(hidden.filter(id => !matching.includes(id))); }}>{t('Show all')}</button>}
        {hideAll && <button type="button" onClick={() => { setHeldPlacements(new Map()); onHide!([...new Set([...hidden, ...matching])]); }}>{t('Hide all')}</button>}
        {connected && onRefresh && <button type="button" disabled={refreshing} aria-busy={refreshing || undefined} onClick={onRefresh}>{refreshing ? t('Refreshing…') : t('Refresh')}</button>}
      </div>}
    </div>
    {!connected ? <p>{t('Connect and sign in to load the model list.')}</p> : !listed.length ? <p>{t('This agent has not reported a model list. Its configured default can still be used.')}</p> : <>
      {onHide && (models.length > 6 || query.length > 0) && <label className="model-search runtime-model-search"><Icon name="search" size={13}/><input type="search" value={query} placeholder={t('Search models')} aria-label={t('Search models')} onChange={event => setQuery(event.target.value)} onKeyDown={event => {
        if (event.key === 'Escape' && query) { event.preventDefault(); event.stopPropagation(); setQuery(''); }
      }}/></label>}
      {onHide
        ? <div className="runtime-model-list runtime-model-toggles" role="group" aria-label={t('Models offered in the model picker')}>
            {matches.map((model, index) => {
              const reported = reportedIds.has(model.id);
              const shown = reported && !isHidden(model.id);
              const starred = isStarred(model.id);
              const group = groupOf(model);
              const prev = matches[index - 1];
              const startsGroup = !searching && (prev === undefined || groupOf(prev) !== group);
              const showGroupHead = startsGroup && (
                (group === 'favorite' && favoriteCount > 0) ||
                (group === 'visible' && favoriteCount > 0) ||
                group === 'hidden'
              );
              const displaySlug = formatModelSlug(model.id);
              const label = formatModelDisplayName(model);
              const source = formatModelSource(model, listed);
              const rowLabel = formatModelSelectLabel(model, listed);
              const hasSlug = Boolean(label && displaySlug && label !== displaySlug);
              const needsSlug = hasSlug && listed.some(
                other => other.id !== model.id && formatModelDisplayName(other) === label && formatModelSource(other, listed) === source,
              );
              const caps: string[] = [];
              if (source) caps.push(source);
              if (model.serviceTiers?.length) caps.push(t('Fast mode'));
              const favIdx = starred ? favoriteModels.findIndex(item => item.id === model.id) : -1;
              const canMoveUp = Boolean(onMoveFavorite && !searching && starred && favIdx > 0);
              const canMoveDown = Boolean(onMoveFavorite && !searching && starred && favIdx >= 0 && favIdx < favoriteModels.length - 1);
              return <Fragment key={model.id}>
                {showGroupHead && (
                  <div className="runtime-model-group-label">
                    {group === 'favorite' ? t('Favorites') : group === 'hidden' ? t('Hidden from picker') : t('All')}
                  </div>
                )}
                <div className={'runtime-model-chip runtime-model-row' + (shown ? '' : ' is-hidden')}>
                  {onToggleFavorite ? (
                    <button
                      type="button"
                      className={'runtime-model-star' + (starred ? ' is-favorite' : '')}
                      aria-pressed={starred}
                      aria-label={starred ? t('Remove {model} from favorites', { model: rowLabel }) : t('Add {model} to favorites', { model: rowLabel })}
                      title={starred ? t('Remove from favorites') : t('Add to favorites')}
                      onClick={() => onToggleFavorite(model.id)}
                    >
                      <Icon name={starred ? 'starFilled' : 'star'} size={12}/>
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className={'runtime-model-toggle' + (needsSlug ? ' has-required-slug' : '')}
                    aria-label={rowLabel}
                    aria-pressed={shown}
                    disabled={!reported}
                    title={source && rowLabel !== label ? `${displaySlug} · ${source}` : displaySlug}
                    onClick={() => toggle(model.id)}
                  >
                    <span>{label}</span>
                    {hasSlug && <code className={'runtime-model-slug' + (needsSlug ? ' is-required' : '')}>{displaySlug}</code>}
                    {caps.length > 0 && <small className="runtime-model-meta">{caps.join(' · ')}</small>}
                    <i className={'runtime-model-pill' + (shown ? ' is-on' : '')} aria-hidden="true"/>
                  </button>
                  {starred && onMoveFavorite && !searching && favoriteCount > 1 && (
                    <span className="runtime-model-move">
                      <button type="button" className="icon-button" disabled={!canMoveUp} aria-label={t('Move {model} up', { model: rowLabel })} onClick={() => onMoveFavorite(model.id, -1)}><Icon name="chevronUp" size={12}/></button>
                      <button type="button" className="icon-button" disabled={!canMoveDown} aria-label={t('Move {model} down', { model: rowLabel })} onClick={() => onMoveFavorite(model.id, 1)}><Icon name="chevronDown" size={12}/></button>
                    </span>
                  )}
                </div>
              </Fragment>;
            })}
          </div>
        : <ul className="runtime-model-list">{matches.map(model => {
          const displaySlug = formatModelSlug(model.id);
          const label = formatModelDisplayName(model);
          const source = formatModelSource(model, listed);
          const rowLabel = formatModelSelectLabel(model, listed);
          return <li key={model.id} title={source && rowLabel !== label ? `${displaySlug} · ${source}` : displaySlug}>
            <span>{rowLabel}</span>{model.isDefault && <small>{t('Default')}</small>}
          </li>;
        })}</ul>}
      {searching && !matches.length && <p className="runtime-model-empty">{t('No models match “{query}”', { query: query.trim() })}</p>}
    </>}
  </section>;
}
