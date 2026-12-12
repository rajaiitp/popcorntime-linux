(function (App){
    'use strict';

    App.View.QualitySelector = Marionette.View.extend({
        template: '#quality-selector-tpl',
        ui: {
            list: '.sdow-quality',
        },
        events: {
            'click .qselect': 'selectItem',
            'click .qall': 'selectAll',
        },
        initialize: function () {
            // A click on "All" sticks for the session (a chosen quality is
            // saved as the default quality setting instead)
            this.model.set('allChosen', !!App.torrentListAllChosen);
            this.updateTorrents(this.model.get('torrents'));
        },

        onAttach: function () {
            this.initQuality();
        },

        initQuality: function() {
            var selectedKey = this.model.get('selectedQuality');
            if (!selectedKey || !this.model.get('sortedTorrents')[selectedKey]) {
                selectedKey = null;
            }
            if (!selectedKey) {
                for (let [key, torrent] of Object.entries(this.model.get('sortedTorrents'))) {
                    if (!torrent) {
                        continue;
                    }
                    if (!selectedKey || Common.qualityCollator.compare(key, Settings[this.model.get('defaultQualityKey')]) <= 0) {
                        selectedKey = key;
                    }
                }
            }
            // keep a chosen "All" when the torrents are refreshed (e.g.
            // Torrentio sources arriving later); Watch Now still gets a quality
            this.selectQuality(selectedKey, this.model.get('allChosen'));
        },

        updateTorrents: function (torrents) {
            torrents = torrents || {};
            let keys = Object.keys(torrents).sort(Common.qualityCollator.compare);
            let sortedTorrents = {};
            for (let key of this.model.get('required')) {
                sortedTorrents[key] = false;
            }
            for (let key of keys) {
                // TODO: it exist in episodes - need know why
                if (key === '0') {
                    continue;
                }
                sortedTorrents[key] = torrents[key];
            }

            this.model.set('sortedTorrents', sortedTorrents);
            this.render();
            this.initQuality();
        },

        selectNext: function () {
            var sorted = this.model.get('sortedTorrents');
            var keys = Object.keys(sorted).filter(function (key) { return sorted[key]; });
            if (!keys.length) {
                return;
            }
            // from "All" (no current quality) go to the first quality
            var lastKey = this.model.get('allChosen') ? null : this.model.get('selectedQuality');
            var nextKey = keys[(keys.indexOf(lastKey) + 1) % keys.length];
            this.chooseAll(false);
            this.selectQuality(nextKey);
            AdvSettings.set(this.model.get('defaultQualityKey'), nextKey);
        },

        selectItem: function (e) {
            var key = $(e.currentTarget).text();
            this.chooseAll(false);
            this.selectQuality(key);
            AdvSettings.set(this.model.get('defaultQualityKey'), key);
        },

        // click on "All": list every source; Watch Now keeps its quality
        selectAll: function () {
            this.chooseAll(true);
            this.showAll();
        },

        chooseAll: function (chosen) {
            this.model.set('allChosen', chosen);
            App.torrentListAllChosen = chosen;
        },

        showAll: function () {
            $(this.ui.list).find('div').removeClass('active');
            $(this.ui.list).find('.qall').addClass('active');
            this.setListFilter('all');
        },

        // The source list (TorrentList) shows only this quality, or all
        setListFilter: function (filter) {
            App.torrentListFilter = filter;
            App.vent.trigger('torrentlist:filter', filter);
        },

        selectQuality: function (key, keepAll) {
            if (key === null || key === undefined || !this.model.get('sortedTorrents')[key]) {
                // nothing at any quality (yet): list everything, without
                // making "All" stick, so a quality is picked once sources arrive
                this.showAll();
                return;
            }
            this.model.set('selectedQuality', key);
            if (keepAll) {
                this.showAll();
            } else {
                $(this.ui.list).find('div').removeClass('active');
                $(this.ui.list).find('.qselect').filter(function () {
                    return $(this).text() === key;
                }).addClass('active');
                this.setListFilter(key);
            }
            var torrents = this.model.get('sortedTorrents');
            var callback = this.model.get('selectCallback');
            callback(torrents[key], key);
        },
    });
})(window.App);
