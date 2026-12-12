(function (App){
    'use strict';

    App.View.TorrentList = Marionette.View.extend({
        template: '#torrent-list-tpl',
        ui: {
        },

        events: {
            'click .item-play': 'addItem',
            'click .item-download': 'addItem',
            'mousedown .provider img': 'openSource',
            'contextmenu .item-row td:not(.provider)': 'copyMagnet',
        },

        initialize: function() {
            this.model.set('torrents', []);
            this.model.set('loading', !this.model.get('quiet'));
            this.icons = App.Providers.get('Icons');
            // the quality chips (QualitySelector) filter this list
            this.listenTo(App.vent, 'torrentlist:filter', this.applyFilter);
        },

        onAttach: function () {
            this.model.set('torrents', []);
            this.model.get('promise')
                .then((data) => this.updateTorrents(data || []))
                .catch((error) => {
                    win.warn('Source list failed:', error);
                    this.model.set({loading: false, torrents: []});
                    this.render();
                    this.applyFilter();
                });
        },

        // Show only rows of the selected quality ("all" shows every row);
        // sources without a recognised quality count as "Unknown".
        applyFilter: function (filter) {
            filter = String(filter || App.torrentListFilter || 'all').toLowerCase();
            const normalize = (quality) => {
                quality = String(quality || 'Unknown').toLowerCase();
                return quality === '4k' ? '2160p' : quality;
            };
            const torrents = this.model.get('torrents');
            let shown = 0;
            this.$('tr.item-row').each((i, row) => {
                const torrent = torrents[$(row).data('key')];
                const match = filter === 'all' || normalize(torrent && torrent.quality) === filter;
                $(row).toggle(match);
                shown += match ? 1 : 0;
            });
            this.$('tr.no-match').toggle(!this.model.get('quiet') && !this.model.get('loading') && shown === 0);
        },

        updateTorrents: function (torrents) {
            const provider = this.model.get('provider');
            let loadIcons = [];
            for(let torrent of torrents) {
                loadIcons.push(this.icons.getLink(provider, torrent.provider)
                    .then((icon) => torrent.icon = icon || '/src/app/images/icons/' + torrent.provider + '.png')
                    .catch((error) => { !torrent.icon ? torrent.icon = '/src/app/images/icons/' + torrent.provider + '.png' : null; }));
            }
            Promise.all(loadIcons).then((data) => {
                this.model.set({loading: false, torrents: torrents});
                this.render();
                this.applyFilter();
                this.$('.tooltipped').tooltip({
                    delay: {
                        'show': 1200,
                        'hide': 100
                    }
                });
                if ($('.loading .maximize-icon').is(':visible') || $('.player .maximize-icon').is(':visible')) {
                    $('#torrent-list .item-row, #torrent-show-list .item-row, #torrent-list .item-play, #torrent-show-list .item-play').addClass('disabled').prop('disabled', true);
                }
            });
        },

        getTorrent: function(node) {
            const key = $(node).parents('tr').data('key');
            return this.model.get('torrents')[key];
        },

        openSource: function(e) {
            const torrent = this.getTorrent(e.target);
            if (torrent.source) {
                Common.openOrClipboardLink(e, torrent.source, i18n.__('source link'));
            }
        },

        copyMagnet: function(e) {
            const torrent = this.getTorrent(e.target);
            const magnetLink = torrent.url.split('&tr=')[0] + _.union(decodeURIComponent(torrent.url).replace(/\/announce/g, '').split('&tr=').slice(1), Settings.trackers.forced.toString().replace(/\/announce/g, '').split(',')).map(t => `&tr=${t}/announce`).join('');
            Common.openOrClipboardLink(e, magnetLink, i18n.__('magnet link'));
        },

        addItem: function (e) {
            e.stopPropagation();
            const torrent = this.getTorrent(e.target);
            const download = !$(e.target).hasClass('item-play');
            const backdrop = ($('.backdrop')[0] && $('.backdrop')[0].style ? $('.backdrop')[0].style.backgroundImage : ($('.shb-img')[0] && $('.shb-img')[0].style ? $('.shb-img')[0].style.backgroundImage : null));
            Settings.droppedMagnet = torrent.url || null;
            Settings.droppedMagnetName = torrent.title || null;
            if ($('.meta-container .title').text()) {
                torrent.title = $('.meta-container .title').text();
            } else if ($('.sh-metadata .shm-title').text()) {
                torrent.title = $('.sh-metadata .shm-title').text() + ' - ' + $('.sdoi-number').text() + ' - ' + $('.sdoi-title').text();
            }
            var torrentStart = new Backbone.Model({
                torrent: torrent.url,
                title: this.model.get('select') && !download ? null : torrent.title,
                backdrop: backdrop ? backdrop.replace('url("', '').replace('")', '') : null,
                defaultSubtitle: $('#subs-dropdown .selected-lang')[0] ? $('#subs-dropdown .selected-lang')[0].classList[$('#subs-dropdown .selected-lang')[0].classList.length - 1] : Settings.subtitle_language,
                imdb_id: $('.list .items .item.selected')[0] ? $('.list .items .item.selected')[0].dataset.imdbId : null,
                season: $('.tab-episode.active')[0] ? $('.tab-episode.active')[0].attributes['data-season'].value : null,
                episode: $('.tab-episode.active')[0] ? $('.tab-episode.active')[0].attributes['data-episode'].value : null,
                file_name: torrent.file || '',
                file_index: torrent.file_index,
                device: App.Device.Collection.selected
            });
            App.vent.trigger('stream:start', torrentStart, download ? 'downloadOnly' : '' );
            if (download) {
                if (Settings.showSeedboxOnDlInit) {
                    App.previousview = App.currentview;
                    App.currentview = 'Seedbox';
                    App.vent.trigger('seedbox:show');
                    $('.filter-bar').find('.active').removeClass('active');
                    $('#filterbar-seedbox').addClass('active');
                    $('#nav-filters, .right .search').hide();
                } else {
                    $('.notification_alert').stop().text(i18n.__('Download added')).fadeIn('fast').delay(1500).fadeOut('fast');
                }
            }
        },
    });
})(window.App);
