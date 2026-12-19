(function() {
  var EpixFrame = window.EpixFrame;

  // Join against the owner-signed include, never a user-provided author field.
  // Keep data.json IDs authoritative so a colliding record cannot replace a
  // legacy post, claim its comments or change its permalink.
  const postingXid = "SELECT value FROM keyvalue JOIN json USING (json_id) WHERE directory = 'users' AND file_name = 'content.json' AND key = 'posting_xid'";
  const ownerRules = "j.directory = 'users' AND j.file_name = 'content.json'";
  const visiblePosts = "(SELECT post.*, NULL AS posting_xid FROM post UNION ALL " +
    "SELECT a.* FROM archived_post AS a JOIN json AS j USING (json_id) WHERE " + ownerRules + " " +
    "AND NOT EXISTS (SELECT 1 FROM post WHERE post.post_id = a.post_id) UNION ALL " +
    "SELECT p.*, substr(j.directory, 7) AS posting_xid FROM xid_post AS p JOIN json AS j USING (json_id) " +
    "WHERE j.file_name = 'posts.json' AND j.directory = 'users/' || (" + postingXid + ") " +
    "AND p.post_id BETWEEN 1 AND 9007199254740991 AND p.title IS NOT NULL AND p.body IS NOT NULL " +
    "AND NOT EXISTS (SELECT 1 FROM post WHERE post.post_id = p.post_id) " +
    "AND NOT EXISTS (SELECT 1 FROM archived_post WHERE archived_post.post_id = p.post_id)) AS post";

  // Revoking posts.json can invalidate the author's entire old user manifest.
  // The raw ID index includes tombstones. An edit or deletion supersedes just
  // that reply, even when a new device only has part of the original thread.
  const visibleComments = "(SELECT c.*, j.directory, k.value AS cert_user_id, 0 AS archived FROM comment AS c " +
    "JOIN json AS j USING (json_id) " +
    "LEFT JOIN json AS info ON info.directory = j.directory AND info.file_name = 'content.json' " +
    "LEFT JOIN keyvalue AS k ON k.json_id = info.json_id AND k.key = 'cert_user_id' UNION ALL " +
    "SELECT a.*, 1 AS archived FROM archived_comment AS a JOIN json AS j USING (json_id) WHERE " + ownerRules + " " +
    "AND NOT EXISTS (SELECT 1 FROM comment_record AS r JOIN json AS src USING (json_id) " +
    "WHERE src.directory = a.directory AND r.post_id = a.post_id)) AS comment";

  class EpixBlog extends EpixFrame {
    get visibleComments() {
      return visibleComments;
    }

    async postingHistory(name, declared) {
      const [grant, posts, comments] = await Promise.all([
        this.cmd("dbQuery", ["SELECT access.value, files.file_name FROM (" + postingXid + ") AS access " +
          "LEFT JOIN json AS files ON files.directory = 'users/' || access.value"]),
        this.cmd("dbQuery", ["SELECT post_id, title, body, date_published, posting_xid FROM " +
          visiblePosts + " WHERE posting_xid = (" + postingXid + ")"]),
        this.cmd("dbQuery", ["SELECT post_id, blog_post_id, body, date_added, directory, cert_user_id FROM " +
          visibleComments + " WHERE directory = 'users/' || (" + postingXid + ")"])
      ]);
      const indexed = new Set(Array.isArray(grant) ? grant.map(row => row.file_name) : []);
      const pending = ["posts.json", "comments.json"].some(file => declared?.[file] && !indexed.has(file));
      if (pending || grant?.[0]?.value !== name || !Array.isArray(posts) || !Array.isArray(comments) ||
          posts.some(post => post.posting_xid !== name) || comments.some(comment => comment.directory !== "users/" + name)) {
        throw new Error("Could not verify the posting history. Try again to sync the latest posts and comments.");
      }
      return {posts, comments, liveComments: indexed.has("comments.json")};
    }

    init() {
      this.data = null;
      this.site_info = null;
      this.server_info = null;
      this.page = 1;
      this.my_post_votes = {};
      this.initial_load = true;
      this.authors = new BlogAuthors(this);
      if (window.BlogLogo && document.querySelector(".blog-logo-controls") && document.querySelector(".avatar-link img.avatar")) {
        this.blogLogo = new BlogLogo(this);
      }
      if (window.BlogFavicon && document.querySelector(".blog-favicon-controls")) {
        this.blogFavicon = new BlogFavicon(this, document.querySelector(".blog-favicon-controls"));
      }

      this.event_page_load = $.Deferred();
      this.event_site_info = $.Deferred();

      this.publish = this.publish.bind(this);
      this.getObject = this.getObject.bind(this);
      this.getContent = this.getContent.bind(this);
      this.saveContent = this.saveContent.bind(this);
      this.submitPostVote = this.submitPostVote.bind(this);
      this.pageLoaded = this.pageLoaded.bind(this);
      this.actionSetSiteInfo = this.actionSetSiteInfo.bind(this);
      this.setSiteinfo = this.setSiteinfo.bind(this);

      var self = this;
      $(".publishbar").off("click").on("click", this.publish);

      // Editable items on own site
      $.when(this.event_page_load, this.event_site_info).done(function() {
        if (self.canEditBlog()) {
          self.addInlineEditors();
          self.checkPublishbar();
          $(".posts .button.new").css("display", "inline-block");
          $(".editbar .icon-help").off("click").on("click", function() {
            $(".editbar .markdown-help").css("display", "block");
            $(".editbar .markdown-help").toggleClassLater("visible", 10);
            $(".editbar .icon-help").toggleClass("active");
            return false;
          });
        }
      });

      $.when(this.event_site_info).done(function() {
        self.log("event site info");
        self.initFollowButton();
      });

      $(".left-more-link").on("click", function() {
        $(".left .left-more").slideToggle();
        $(".left").toggleClass("show-more");
        return false;
      });

      this.log("inited!");
    }

    initFollowButton() {
      this.follow = new Follow($(".feed-follow"));
      this.follow.addFeed("Posts", "SELECT post_id AS event_uri, 'post' AS type, date_published AS date_added, title AS title, body AS body, '?Post:' || post_id AS url FROM " + visiblePosts, true);

      const commentFeed = " AS type, date_added, post.title AS title, comment.cert_user_id || ': ' || comment.body AS body, " +
        "'?Post:' || comment.blog_post_id AS url FROM " + visibleComments + " JOIN " + visiblePosts + " ON comment.blog_post_id = post.post_id";
      if (Page.site_info.cert_user_id) {
        var user_dir = Page.site_info.xid_directory || Page.site_info.auth_address;
        var username = User.xid_name || user_dir;
        this.follow.addFeed("Username mentions", "SELECT 'mention'" + commentFeed +
          " WHERE comment.body LIKE '%[" + username + "%' OR comment.body LIKE '%@" + username + "%'", true);
      }

      this.follow.addFeed("Comments", "SELECT 'comment'" + commentFeed);
      this.follow.init();
    }

    queryRows(query, cb, attempt) {
      this.cmd("dbQuery", [query], (rows) => {
        if (Array.isArray(rows)) { cb(rows); return; }
        this.log("Database query is not ready:", rows && rows.error);
        if ((attempt || 0) < 20) {
          setTimeout(() => this.queryRows(query, cb, (attempt || 0) + 1), 1500);
        } else if (this.initial_load) {
          this.setLoadingProgress(45, "The blog database is still unavailable. Retry loading.");
        }
      });
    }

    loadData(query, cb) {
      var self = this;
      if (!query) query = "new";
      if (query === "old") {
        query = "SELECT key, value FROM json LEFT JOIN keyvalue USING (json_id) WHERE path = 'data.json'";
      } else {
        query = "SELECT key, value FROM json LEFT JOIN keyvalue USING (json_id) WHERE directory = '' AND file_name = 'data.json' " +
          "UNION ALL SELECT 'posting_xid', (" + postingXid + ")";
      }
      this.queryRows(query, function(res) {
        self.data = {};
        if (res) {
          for (var i = 0; i < res.length; i++) {
            self.data[res[i].key] = res[i].value;
          }
          if (!$(".left").hasClass("editing-object")) {
            $(".left [data-editable='title']").html(self.data.title || "").data("content", self.data.title || "");
            $(".left [data-editable='description']").html(self.data.description ? Text.renderMarked(self.data.description) : "").data("content", self.data.description || "");
            $(".left [data-editable='links']").html(self.data.links ? Text.renderMarked(self.data.links) : "").data("content", self.data.links || "");
          }
        }
        // Re-evaluate against the data that just loaded, so a bar shown
        // from a stale mid-update read converges instead of sticking.
        self.blogLogo?.refresh();
        self.authors?.refresh();
        self.checkPublishbar();
        if (cb) cb();
      });
    }

    loadLastcomments(type, cb) {
      if (!type) type = "show";
      if (!cb) cb = false;
      var self = this;
      var query = "SELECT comment.*, post.title AS post_title FROM " + visibleComments + " " +
        "JOIN " + visiblePosts + " ON (comment.blog_post_id = post.post_id) " +
        "WHERE post.title IS NOT NULL " +
        "ORDER BY date_added DESC LIMIT 3";

      this.queryRows(query, function(res) {
        $(".lastcomments .lastcomment:not(.template)").remove();
        $(".lastcomments").toggle(res.length > 0);
        res.reverse();
        for (var i = 0; i < res.length; i++) {
          var lastcomment = res[i];
          var elem = $(".lastcomment.template").clone().removeClass("template");
          if (type !== "noanim") elem.cssSlideDown();
          elem.prependTo(".lastcomments ul");
          self.applyLastcommentdata(elem, lastcomment);
        }
        if (cb) cb();
      });
    }

    applyLastcommentdata(elem, lastcomment) {
      var user_address = lastcomment.directory.replace("users/", "");
      var resolve_address = user_address;
      // site_info only tells us whether this comment is our own, which is a
      // display detail. Without it, still render the comment rather than
      // throwing: the row is already in the page by this point, so throwing
      // leaves whatever the template held standing as if it were a comment.
      var site_info = Page.site_info || {};
      if (user_address === site_info.xid_directory) {
        resolve_address = site_info.auth_address;
      }
      elem.data("xid-author", resolve_address || "");
      User.resolveXidName(resolve_address, function(name, tld, avatar) {
        if (elem.data("xid-author") !== (resolve_address || "")) return;
        User.showCommentAvatar(elem.find(".user_name"), name && avatar, 16);
        if (name) {
          var display = name + "." + tld;
          elem.find(".user_name").text(display + ":").css("color", Text.toColor(display));
        } else {
          elem.find(".user_name").text(Text.formatUsername(user_address) + ":").css("color", Text.toColor(user_address));
        }
      });

      var body = Text.renderMarked(lastcomment.body);
      body = body.replace(/[\r\n]/g, " ");
      body = body.replace(/<blockquote>.*?<\/blockquote>/g, " ");
      body = body.replace(/<.*?>/g, " ");
      if (body.length > 60) {
        body = body.substring(0, 61).replace(/(.*) .*?$/, "$1") + " ...";
      }
      elem.find(".body").html(body);

      var title_hash = lastcomment.post_title.replace(/[#?& ]/g, "+").replace(/[+]+/g, "+");
      var comment_address = lastcomment.post_id + "_" + lastcomment.directory.replace('users/', '');
      elem.find(".postlink").text(lastcomment.post_title).attr("href", "?Post:" + lastcomment.blog_post_id + ":" + title_hash);
      elem.find(".postlink").off("click").on("click", function() {
        // Storage throws inside the node's opaque-origin sandbox; the jump is a nicety.
        try { sessionStorage.setItem("scroll_to_comment", "comment_" + comment_address); } catch (e) {}
      });
    }

    applyPagerdata(page, limit, has_next) {
      var pager = $(".pager");
      if (page > 1) {
        pager.find(".prev").css("display", "inline-block").attr("href", "?page=" + (page - 1));
      }
      if (has_next) {
        pager.find(".next").css("display", "inline-block").attr("href", "?page=" + (page + 1));
      }
    }

    routeUrl(url) {
      this.log("Routing url:", url);
      var match;
      if (match = url.match(/Post:([0-9]+)/)) {
        $("body").addClass("page-post");
        this.post_id = parseInt(match[1]);
        var comment_match = url.match(/:(comment_[^\s:]+)\s*$/);
        this.scroll_to_comment = comment_match ? comment_match[1] : null;
        if (!this.scroll_to_comment) {
          // Storage throws inside the node's opaque-origin sandbox; never let it stop routing.
          try {
            var pending = sessionStorage.getItem("scroll_to_comment");
            if (pending) {
              this.scroll_to_comment = pending;
              sessionStorage.removeItem("scroll_to_comment");
            }
          } catch (e) {}
        }
        this.pagePost();
      } else {
        $("body").addClass("page-main");
        if (match = url.match(/page=([0-9]+)/)) {
          this.page = parseInt(match[1]);
        }
        this.pageMain();
      }
    }

    // - Pages -

    pagePost() {
      var self = this;
      this.cmd("dbQuery", ["SELECT *, (SELECT COUNT(*) FROM post_vote WHERE post_vote.post_id = post.post_id) AS votes FROM " + visiblePosts + " WHERE post_id = " + this.post_id + " LIMIT 1"], function(res) {
        var parse_res = function(res) {
          if (res.length) {
            var post = res[0];
            self.applyPostdata($(".post-full"), post, true);
            $(".post-full").css("display", "block");
            $(".post-full .like").attr("id", "post_like_" + post.post_id).off("click").on("click", self.submitPostVote);
            $(".notfound").css("display", "none");
            if (self.scroll_to_comment) {
              var target_id = self.scroll_to_comment;
              Comments.pagePost(self.post_id, function() {
                setTimeout(function() {
                  var target = document.getElementById(target_id);
                  if (target) {
                    target.scrollIntoView({behavior: "smooth", block: "center"});
                    $(target).addClass("comment-highlight");
                    setTimeout(function() { $(target).removeClass("comment-highlight"); }, 1500);
                  }
                }, 300);
              });
            } else {
              Comments.pagePost(self.post_id);
            }
          } else {
            $(".notfound").css("display", "block");
            $(".post-full").css("display", "none");
          }
          self.pageLoaded();
          User.checkCert();
        };

        if (!Array.isArray(res)) {
          self.queryRows("SELECT *, -1 AS votes FROM " + visiblePosts + " WHERE post_id = " + self.post_id + " LIMIT 1", parse_res);
        } else {
          parse_res(res);
        }
      });
    }

    pageMain() {
      var self = this;
      var limit = 15;
      var query = "SELECT post.*, COUNT(comment.post_id) AS comments, " +
        "(SELECT COUNT(*) FROM post_vote WHERE post_vote.post_id = post.post_id) AS votes " +
        "FROM " + visiblePosts + " " +
        "LEFT JOIN " + visibleComments + " ON (comment.blog_post_id = post.post_id) " +
        "GROUP BY post.post_id " +
        "ORDER BY date_published DESC " +
        "LIMIT " + ((this.page - 1) * limit) + ", " + (limit + 1);

      this.cmd("dbQuery", [query], function(res) {
        var parse_res = function(res) {
          var s = +(new Date);
          if (res.length > limit) {
            res.pop();
            self.applyPagerdata(self.page, limit, true);
          } else {
            self.applyPagerdata(self.page, limit, false);
          }

          res.reverse();
          for (var i = 0; i < res.length; i++) {
            var post = res[i];
            var elem = $("#post_" + post.post_id);
            if (elem.length === 0) {
              elem = $(".post.template").clone().removeClass("template").attr("id", "post_" + post.post_id);
              elem.prependTo(".posts");
              elem.find(".like").attr("id", "post_like_" + post.post_id).off("click").on("click", self.submitPostVote);
            }
            self.applyPostdata(elem, post);
          }
          self.pageLoaded();
          self.log("Posts loaded in", ((+(new Date)) - s), "ms");

          $(".posts .new").off("click").on("click", function(event) {
            event.preventDefault();
            if (!self.canEditBlog()) return;
            self.cmd("fileGet", ["data/data.json"], function(res) {
              var data = JSON.parse(res);
              data.post.unshift({
                post_id: data.next_post_id,
                title: "New blog post",
                date_published: (+(new Date)) / 1000,
                body: "Blog post body"
              });
              data.next_post_id += 1;

              var elem = $(".post.template").clone().removeClass("template");
              self.applyPostdata(elem, data.post[0]);
              elem.hide();
              elem.prependTo(".posts").slideDown();
              self.addInlineEditors(elem);

              self.writeData(data);
            });
          });
        };

        if (!Array.isArray(res)) {
          var query2 = "SELECT post.*, COUNT(comment.post_id) AS comments, -1 AS votes " +
            "FROM " + visiblePosts + " " +
            "LEFT JOIN " + visibleComments + " ON (comment.blog_post_id = post.post_id) " +
            "GROUP BY post.post_id " +
            "ORDER BY date_published DESC " +
            "LIMIT " + ((self.page - 1) * limit) + ", " + (limit + 1);
          self.queryRows(query2, parse_res);
        } else {
          parse_res(res);
        }
      });
    }

    // - EOF Pages -

    // All page content loaded
    pageLoaded() {
      $("body").addClass("loaded");
      $('pre code').each(function(i, block) {
        hljs.highlightBlock(block);
      });
      this.event_page_load.resolve();
      this.cmd("innerLoaded", true);
      if (this.initial_load) {
        this.initial_load = false;
        this.setLoadingProgress(100, "Ready!");
        this.hideLoading();
      }
    }

    addInlineEditors(parent) {
      this.logStart("Adding inline editors");
      var elems = $("[data-editable]", parent).filter(function() {
        return !$(this).closest(".template, .meditor, .xid-post").length;
      });
      for (var i = 0; i < elems.length; i++) {
        var elem = $(elems[i]);
        if (!elem.data("editor") && !elem.hasClass("editor")) {
          var editor = new InlineEditor(elem, this.getContent, this.saveContent, this.getObject);
          elem.data("editor", editor);
        }
      }
      this.logEnd("Adding inline editors");
    }

    addImageZoom(parent) {
      var self = this;
      $("img", parent).each(function(i, img_elem) {
        img_elem.onload = function() {
          var $img = $(img_elem);
          var alt = $img.attr("alt");
          var size = alt ? alt.match("([0-9]+)x([0-9]+)") : null;
          if (!size) return;
          if ($img.width() < parseInt(size[1]) || $img.height() < parseInt(size[2])) {
            $img.attr("data-action", "zoom");
          }
          img_elem.onload = null;
        };
        if (img_elem.complete) {
          img_elem.onload();
        }
      });
    }

    canEditBlog() {
      return !!(this.site_info?.settings?.own || this.site_info?.privatekey || this.data?.demo);
    }

    checkPublishbar() {
      // Only a session that can actually sign gets the bar. It used to show
      // for plain visitors too: every siteInfo event re-ran this check, and
      // mid-update the freshly rebuilt db (new data.json "modified" stamp)
      // races the siteInfo still carrying the previous content.json stamp,
      // so the condition flipped true and the bar stuck until the next event.
      var can_sign = this.site_info && (this.site_info.settings.own || this.site_info.privatekey);
      if (can_sign && this.data != null && (this.blogLogo?.pendingPublish || this.blogFavicon?.needsPublish() || !this.data["modified"] || this.data["modified"] > this.site_info.content.modified)) {
        $(".publishbar").addClass("visible");
      } else {
        $(".publishbar").removeClass("visible");
      }
    }

    publish() {
      if (!this.site_info?.settings?.own && !this.site_info?.privatekey) return false;
      var self = this;
      var logoChange = this.blogLogo?.pendingPublish;
      var faviconChange = this.blogFavicon?.pendingPublish;
      var published = function(res) {
        self.log("Publish result:", res);
        if (res === "ok" && logoChange && self.blogLogo.pendingPublish === logoChange) {
          self.blogLogo.pendingPublish = null;
        }
        if (res === "ok" && faviconChange && self.blogFavicon.pendingPublish === faviconChange) {
          self.blogFavicon.pendingPublish = null;
        }
        self.checkPublishbar();
      };
      if (this.site_info.privatekey) {
        this.cmd("sitePublish", ["stored"], published);
      } else {
        this.cmd("wrapperPrompt", ["Enter your private key:", "password"], function(privatekey) {
          $(".publishbar .button").addClass("loading");
          self.cmd("sitePublish", [privatekey], function(res) {
            $(".publishbar .button").removeClass("loading");
            published(res);
          });
        });
      }
      return false;
    }

    applyPostdata(elem, post, full) {
      if (elem.hasClass("editing-object")) return;
      var title_hash = post.title.replace(/[#?& ]/g, "+").replace(/[+]+/g, "+");
      elem.data("object", "Post:" + post.post_id);
      const byXid = !!post.posting_xid;
      elem.toggleClass("xid-post", byXid);
      $(".posting-xid", elem).text(post.posting_xid || "").prop("hidden", !byXid);
      const title = $(".title .editable", elem);
      if (byXid) title.text(post.title);
      else title.html(post.title);
      title.attr("href", "?Post:" + post.post_id + ":" + title_hash).data("content", post.title);
      var date_published = Time.since(post.date_published || (+(new Date)) / 1000);
      post.body = post.body.replace(/^\* \* \*/m, "---");
      if (post.body.match(/^---/m)) {
        date_published += " &middot; " + Time.readtime(post.body);
        $(".more", elem).css("display", "inline-block").attr("href", "?Post:" + post.post_id + ":" + title_hash);
      }
      $(".details .published", elem).html(date_published).data("content", post.date_published);
      if (post.comments > 0) {
        $(".details .comments-num", elem).css("display", "inline").attr("href", "?Post:" + post.post_id + ":" + title_hash);
        if (post.comments > 1) {
          $(".details .comments-num .num", elem).text(post.comments + " comments");
        } else {
          $(".details .comments-num .num", elem).text(post.comments + " comment");
        }
      } else {
        $(".details .comments-num", elem).css("display", "none");
      }

      if (post.votes > 0) {
        $(".like .num", elem).text(post.votes);
      } else if (post.votes === -1) {
        $(".like", elem).css("display", "none");
      } else {
        $(".like .num", elem).text("");
      }

      if (User.my_post_votes[post.post_id]) {
        $(".like", elem).addClass("active");
      }

      this.renderPostBody(elem, post, full, byXid);
    }

    renderPostBody(elem, post, full, byXid) {
      const target = $(".body", elem);
      if (target.data("content") === post.body && target.data("by-xid") === byXid) return;
      const body = full ? post.body : post.body.split("\n---\n", 1)[0];
      const rendered = Text.renderMarked(body);
      // Delegates can author Markdown but cannot add scripts, controls or
      // data-editable attributes to an owner's page.
      const html = byXid ? DOMPurify.sanitize(rendered, {
        ALLOWED_TAGS: ["p", "h1", "h2", "h3", "h4", "h5", "h6", "br", "strong", "em", "del",
          "ol", "ul", "li", "table", "tr", "th", "td", "thead", "tbody", "hr", "blockquote", "code", "pre", "a", "img"],
        ALLOWED_ATTR: ["href", "src", "alt", "title"], ALLOW_DATA_ATTR: false
      }) : rendered;
      target.html(html).data("content", post.body).data("by-xid", byXid);
      this.addImageZoom(elem);
    }

    setLoadingProgress(percent, label) {
      var bar = document.getElementById("loading-bar-fill");
      var step = document.getElementById("loading-step");
      if (bar) bar.style.width = percent + "%";
      if (step) step.textContent = label;
    }

    hideLoading() {
      var overlay = document.getElementById("loading-overlay");
      if (overlay) {
        overlay.classList.add("fade-out");
        setTimeout(function() {
          if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
        }, 500);
      }
    }

    startLoadingTimeout() {
      var self = this;
      setTimeout(function() {
        if (self.initial_load) {
          self.setLoadingProgress(45, "Still loading the blog. You can retry if the connection has stalled.");
          var retry = document.getElementById("loading-retry");
          if (retry) retry.hidden = false;
        }
      }, 15000);
    }

    onOpenWebsocket(e) {
      var self = this;
      this.startLoadingTimeout();
      this.setLoadingProgress(10, "Fetching server info...");
      this.cmd("serverInfo", {}, function(ret) {
        self.server_info = ret;
        var lang = ret.language || "en";
        self.setLoadingProgress(25, "Loading language...");
        loadLanguage(lang, function() {
          self.setLoadingProgress(45, "Loading data...");
          self.cmd("siteInfo", {}, function(site_info) {
            self.setLoadingProgress(65, "Loading site info...");
            self.setSiteinfo(site_info);
            self.loadData("new", function() {
              User.updateMyInfo(function() {
                self.setLoadingProgress(90, "Rendering page...");
                self.routeUrl(window.location.search.substring(1));
                // Migrate only after metadata and identity have loaded.
                self.migrateRecords();
              });
            });
            translateDOM();
          });
          // Depends on site_info (it compares each commenter against our own
          // xid_directory), so it has to wait for siteInfo to land. Issued
          // alongside it, this dbQuery beat it on a fast node and rendered
          // comment rows against a null site_info.
          $.when(self.event_site_info).done(function() {
            self.loadLastcomments("noanim");
          });
        });
      });
    }

    getObject(elem) {
      return elem.parents("[data-object]:first");
    }

    getContent(elem, raw) {
      if (!raw) raw = false;
      var parts = this.getObject(elem).data("object").split(":");
      var type = parts[0];
      var id = parseInt(parts[1]);
      var content = elem.data("content");
      if (elem.data("editable-mode") === "timestamp") {
        content = Time.date(content, "full");
      }
      if (elem.data("editable-mode") === "simple" || raw) {
        return content;
      } else {
        return Text.renderMarked(content);
      }
    }

    saveContent(elem, content, cb) {
      if (!cb) cb = false;
      if (elem.data("deletable") && content === null) return this.deleteObject(elem, cb);
      if (elem.data('editableMode') === "timestamp") {
        elem.data("content", Time.timestamp(content));
      } else {
        elem.data("content", content);
      }
      var parts = this.getObject(elem).data("object").split(":");
      var type = parts[0];
      var id = parseInt(parts[1]);
      if (type === "Post" || type === "Site") {
        this.saveSite(elem, type, id, content, cb);
      } else if (type === "Comment") {
        this.saveComment(elem, type, id, content, cb);
      }
    }

    saveObjectFields(object, changes, cb) {
      var parts = object.data("object").split(":");
      var values = changes.map(function(change) {
        return change.elem.data("editable-mode") === "timestamp" ? Time.timestamp(change.content) : change.content;
      });
      if (values.some((value) => typeof value === "number" && !Number.isFinite(value))) {
        this.cmd("wrapperNotification", ["error", "Enter a valid publication date."]);
        cb(false);
        return;
      }
      this.cmd("fileGet", ["data/data.json"], (res) => {
        var data;
        try { data = JSON.parse(res); } catch (error) {
          this.cmd("wrapperNotification", ["error", "Unable to read blog data. Your edits are still open."]);
          cb(false);
          return;
        }
        var target = parts[0] === "Site" ? data : data && Array.isArray(data.post) && data.post.find((post) => post.post_id === parseInt(parts[1]));
        if (!target) {
          this.cmd("wrapperNotification", ["error", "The edited post is no longer available. Your edits are still open."]);
          cb(false);
          return;
        }
        changes.forEach((change, i) => { target[change.elem.data("editable")] = values[i]; });
        this.writeData(data, (saved) => {
          if (!saved) { cb(false); return; }
          var html = changes.map(function(change, i) {
            change.elem.data("content", values[i]);
            var mode = change.elem.data("editable-mode");
            if (mode === "simple") return values[i];
            if (mode === "timestamp") return Time.since(values[i]);
            return Text.renderMarked(values[i]);
          });
          cb(html);
        });
      });
    }

    saveSite(elem, type, id, content, cb) {
      var self = this;
      this.cmd("fileGet", ["data/data.json"], function(res) {
        var data = JSON.parse(res);
        if (type === "Post") {
          var post = null;
          for (var i = 0; i < data.post.length; i++) {
            if (data.post[i].post_id === id) {
              post = data.post[i];
              break;
            }
          }

          if (elem.data("editable-mode") === "timestamp") {
            content = Time.timestamp(content);
          }

          post[elem.data("editable")] = content;
        } else if (type === "Site") {
          data[elem.data("editable")] = content;
        }

        self.writeData(data, function(res) {
          if (cb) {
            if (res === true) {
              self.cleanupImages();
              if (elem.data("editable-mode") === "simple") {
                cb(content);
              } else if (elem.data("editable-mode") === "timestamp") {
                cb(Time.since(content));
              } else {
                cb(Text.renderMarked(content));
              }
            } else {
              cb(false);
            }
          }
        });
      });
    }

    saveComment(elem, type, id, content, cb) {
      var self = this;
      this.log("Saving comment...", id);
      this.getObject(elem).css("height", "auto");
      // An edit is a new signed version of the same comment record (same
      // post_id), which the merge picks as the causally-latest. It can never
      // touch any other record.
      this.editRecord("comments.json", id, {body: content}, function(res) {
        if (res === true) {
          User.checkCert("updaterules");
          if (cb) cb(Text.renderMarked(content, {"sanitize": true}));
        } else {
          self.cmd("wrapperNotification", ["error", "Comment save error: " + res]);
          if (cb) cb(false);
        }
      });
    }

    deleteObject(elem, cb) {
      var self = this;
      if (!cb) cb = false;
      var parts = elem.data("object").split(":");
      var type = parts[0];
      var id = parseInt(parts[1]);

      if (type === "Post") {
        this.cmd("fileGet", ["data/data.json"], function(res) {
          var data = JSON.parse(res);
          var post = null;
          for (var i = 0; i < data.post.length; i++) {
            if (data.post[i].post_id === id) {
              post = data.post[i];
              break;
            }
          }
          if (!post) { if (cb) cb(false); return; }
          data.post.splice(data.post.indexOf(post), 1);

          self.writeData(data, function(res) {
            if (cb) cb(res === true);
            if (res === true) elem.slideUp();
          });
        });
      } else if (type === "Comment") {
        // A delete is a signed tombstone (deleted:true), NOT an array removal:
        // absence is not deletion on the network, so only a tombstone hides the
        // comment. Blast radius is this one comment.
        this.editRecord("comments.json", id, {deleted: true}, function(res) {
          if (res === true) {
            elem.slideUp();
          }
          if (cb) cb(res === true);
        });
      }
    }

    writeBlogData(data, cb) {
      var self = this;
      if (!this.canEditBlog()) {
        if (cb) cb(false);
        return;
      }
      if (!cb) cb = null;
      if (!data) {
        return this.log("Data missing");
      }
      data.modified = Time.timestamp();
      var json_raw = unescape(encodeURIComponent(JSON.stringify(data, undefined, '\t')));
      this.cmd("fileWrite", ["data/data.json", btoa(json_raw)], function(res) {
        if (res === "ok") {
          self.data.modified = data.modified;
          if (cb) cb(true);
        } else {
          self.cmd("wrapperNotification", ["error", "File write error: " + res]);
          if (cb) cb(false);
        }
        self.checkPublishbar();
      });
    }

    writeData(data, cb) {
      var self = this;
      if (!this.canEditBlog()) {
        if (cb) cb(false);
        return;
      }
      if (!data) return this.log("Data missing");
      this.writeBlogData(data, cb);
      // Updating title in content.json
      this.cmd("fileGet", ["content.json"], function(content) {
        content = content.replace(/"title": ".*?"/, '"title": "' + data.title + '"');
        content = unescape(encodeURIComponent(content));
        self.cmd("fileWrite", ["content.json", btoa(content)], function(res) {
          if (res !== "ok") {
            self.cmd("wrapperNotification", ["error", "Content.json write error: " + res]);
          }
          if (self.site_info["privatekey"]) {
            self.cmd("siteSign", ["stored", "content.json"], function(res) {
              self.log("Sign result", res);
            });
          }
        });
      });
    }

    writePublish(inner_path, data, cb) {
      var self = this;
      this.cmd("fileWrite", [inner_path, data], function(res) {
        if (res !== "ok") {
          self.cmd("wrapperNotification", ["error", "File write error: " + res]);
          cb(false);
          return false;
        }
        self.cmd("sitePublish", {"inner_path": inner_path}, function(res) {
          if (res === "ok") {
            cb(true);
          } else {
            cb(res);
          }
        });
      });
    }

    // --- Signed-CRDT merge records (comments, votes) -----------------------
    // Each collection lives in its OWN merge file data/users/<dir>/<name>.json,
    // shaped { "record_format":"epix-orset-1", "post":[ <record>, ... ] } (the
    // array key is always "post"). The node UNION-merges every write with the
    // on-disk set and folds it to the live winners, so a blank/partial write can
    // never wipe another item, an edit is a superseding version, and a delete is
    // a signed tombstone. The client never does crypto - recordSign fills in
    // author + post_id + sign.

    recordUserDir() {
      return Page.site_info.xid_directory || Page.site_info.auth_address;
    }

    recordPath(collection) {
      return "data/users/" + this.recordUserDir() + "/" + collection;
    }

    recordContentPath() {
      return "data/users/" + this.recordUserDir() + "/content.json";
    }

    // A 128-bit random nonce (hex): the entropy that makes a nonce-based post_id
    // unique.
    randNonce() {
      var a = new Uint8Array(16);
      (window.crypto || window.msCrypto).getRandomValues(a);
      return Array.from(a).map(function(b) { return b.toString(16).padStart(2, "0"); }).join("");
    }

    // Read a collection's merge file (all signed record versions).
    getRecords(collection, cb) {
      Page.cmd("fileGet", {"inner_path": this.recordPath(collection), "required": false}, function(data) {
        var container = data ? JSON.parse(data) : null;
        if (!container || !container.post) {
          container = {"record_format": "epix-orset-1", "post": []};
        }
        cb(container);
      });
    }

    // Sign ONE record and write it to the collection's merge file, then publish
    // the user's content.json. The node union-merges the record into the on-disk
    // set (never overwriting other records) and signs+declares the merge file,
    // which propagates it. cb(true) on success.
    async ensureCloneUserRules(info) {
      if (!info.content?.cloned_from) return;
      const path = "data/users/content.json";
      const manifest = await this.cmd("fileGet", {inner_path: path, required: true});
      const signs = JSON.parse(manifest)?.signs;
      if (signs && Object.keys(signs).length) return;
      // Older nodes copied this template into the clone without signing it.
      // Only initialize the untouched template with the clone owner's key.
      if (!info.privatekey) throw new Error("The blog owner needs to sign the user rules.");
      const template = await this.cmd("fileGet", {
        inner_path: "data-default/users/content-default.json", required: true
      });
      if (!manifest || manifest !== template) throw new Error("The blog owner needs to review and sign the user rules.");
      const result = await this.cmd("sitePublish", {inner_path: path, privatekey: "stored"});
      if (result !== "ok") throw new Error("Could not publish the blog's user rules.");
    }

    async saveRecord(collection, record, cb) {
      const info = this.site_info;
      const recordPath = this.recordPath(collection);
      const contentPath = this.recordContentPath();
      let saved = false;
      try {
        await this.ensureCloneUserRules(info);
        if (this.recordPath(collection) !== recordPath || this.site_info.auth_address !== info.auth_address) {
          throw new Error("The selected identity changed. Please try again.");
        }
        const signed = await this.cmd("recordSign", collection === "posts.json" ? [record, recordPath] : [record]);
        if (this.site_info.auth_address !== info.auth_address || this.recordPath(collection) !== recordPath ||
            (collection === "posts.json" && (!this.authors.canPost() || signed?.author !== info.auth_address))) {
          throw new Error("Posting access or the selected identity changed. Please try again.");
        }
        if (!signed?.sign) throw new Error("Could not sign the record with the selected identity.");
        const container = {record_format: "epix-orset-1", post: [signed]};
        const written = await this.cmd("fileWrite", [recordPath, Text.jsonEncode(container)]);
        if (written !== "ok") throw new Error("Could not write the signed record.");
        if (this.site_info.auth_address !== info.auth_address || this.recordContentPath() !== contentPath) {
          throw new Error("The selected identity changed. Please try again.");
        }
        const published = await this.cmd("sitePublish", {inner_path: contentPath});
        if (published !== "ok") throw new Error("Could not sign and publish the changes.");
        saved = true;
      } catch (error) {
        this.log("saveRecord", collection, error);
        const detail = error instanceof Error ? error.message : "Could not sign and publish the changes.";
        this.cmd("wrapperNotification", ["error", $("<span>").text(detail).html()]);
      }
      if (cb) cb(saved);
      return saved;
    }

    // Build + sign a NEW version of an existing record (an edit or a tombstone)
    // carrying the SAME post_id so the merge supersedes prior versions. clock and
    // supersedes are derived from what is on disk so the fold orders it after
    // every version this device has seen.
    editRecord(collection, post_id, changes, cb) {
      var self = this;
      this.getRecords(collection, function(container) {
        var maxClock = 0, orig = null;
        container.post.forEach(function(r) {
          if (r.post_id === post_id) {
            if (r.clock > maxClock) maxClock = r.clock;
            if (!orig || (r.clock || 0) >= (orig.clock || 0)) orig = r;
          }
        });
        var record = {
          "post_id": post_id,
          "nonce": (orig && orig.nonce) ? orig.nonce : self.randNonce(),
          "clock": Math.max(maxClock + 1, Date.now()),
          "supersedes": maxClock,
          "deleted": changes.deleted === true,
          "date_added": orig ? orig.date_added : Time.timestamp()
        };
        var blog = changes.blog_post_id != null ? changes.blog_post_id : (orig ? orig.blog_post_id : null);
        if (blog != null) record["blog_post_id"] = blog;
        record["body"] = changes.deleted ? "" : (changes.body != null ? changes.body : (orig ? orig.body : ""));
        return self.saveRecord(collection, record, cb);
      });
    }

    // Cast (active) or retract (!active) a vote keyed directly by an integer
    // post_id. Re-voting supersedes the prior vote; a retract is a signed
    // tombstone. The integer post_id is BOTH the CRDT key and the target
    // table's post_id column, so no derivation is needed.
    saveVote(collection, post_id, active, cb) {
      var self = this;
      post_id = parseInt(post_id);
      this.getRecords(collection, function(container) {
        var maxClock = 0, orig = null;
        container.post.forEach(function(r) {
          if (r.post_id === post_id) {
            if (r.clock > maxClock) maxClock = r.clock;
            if (!orig || (r.clock || 0) >= (orig.clock || 0)) orig = r;
          }
        });
        var record = {
          "post_id": post_id,
          "nonce": (orig && orig.nonce) ? orig.nonce : self.randNonce(),
          "clock": Math.max(maxClock + 1, Date.now()),
          "supersedes": maxClock,
          "deleted": !active,
          "date_added": orig ? orig.date_added : Time.timestamp()
        };
        if (active) record["vote"] = 1;
        return self.saveRecord(collection, record, cb);
      });
    }

    // ADDITIVE, per-item idempotent migration of legacy data.json items into the
    // signed-CRDT merge files. Signs only legacy items not already present, and
    // NEVER strips data.json (that last-writer-wins write could clobber items
    // not yet synced). Sync-gated + re-runnable: it runs on load and whenever the
    // user's own data.json syncs, converging as data arrives. Only the user's OWN
    // directory is touched.
    migrateRecords() {
      var self = this;
      if (!(Page.site_info && Page.site_info.auth_address)) return;
      var inner = "data/users/" + this.recordUserDir() + "/data.json";
      Page.cmd("fileGet", {"inner_path": inner, "required": false}, function(data) {
        if (!data) return; // local miss: never create a blank, retry on next sync
        var legacy;
        try { legacy = JSON.parse(data); } catch (e) { return; }
        self.migrateComments((legacy && legacy.comment) || []);
        self.migratePostVotes((legacy && legacy.post_vote) || {});
        self.migrateCommentVotes((legacy && legacy.comment_vote) || {});
      });
    }

    // Sign a batch of records and union-write them to a collection with ONE
    // publish. Additive - the node merges, so this never removes anything.
    migrateBatch(collection, records, cb) {
      var self = this;
      var signed = [];
      var i = 0;
      var signNext = function() {
        if (i >= records.length) {
          if (!signed.length) { if (cb) cb(); return; }
          var merged = {"record_format": "epix-orset-1", "post": signed};
          Page.cmd("fileWrite", [self.recordPath(collection), Text.jsonEncode(merged)], function() {
            Page.cmd("sitePublish", {"inner_path": self.recordContentPath()}, function(res) {
              self.log("migrate published", collection, signed.length, res);
              if (cb) cb();
            });
          });
          return;
        }
        Page.cmd("recordSign", [records[i++]], function(s) {
          if (s && !s.error) signed.push(s);
          signNext();
        });
      };
      signNext();
    }

    migrateComments(items) {
      var self = this;
      if (!items.length) return;
      this.getRecords("comments.json", function(container) {
        var have = {};
        container.post.forEach(function(r) { have[r.post_id] = true; });
        var records = [];
        items.forEach(function(c) {
          if (!c || c.comment_id == null || have[c.comment_id]) return;
          records.push({
            "post_id": c.comment_id,          // keep legacy id (idempotency + continuity)
            "nonce": self.randNonce(),
            "clock": 1,
            "supersedes": 0,
            "deleted": false,
            "blog_post_id": c.post_id,        // the blog post this comment is on
            "body": c.body != null ? c.body : "",
            "date_added": c.date_added
          });
        });
        self.migrateBatch("comments.json", records);
      });
    }

    migratePostVotes(votes) {
      var self = this;
      var keys = Object.keys(votes);
      if (!keys.length) return;
      this.getRecords("post_votes.json", function(container) {
        var have = {};
        container.post.forEach(function(r) { have[r.post_id] = true; });
        var records = [];
        keys.forEach(function(k) {
          if (have[parseInt(k)]) return;
          records.push({
            "post_id": parseInt(k),           // blog post id = CRDT key + column
            "nonce": self.randNonce(),
            "vote": 1,
            "clock": 1,
            "supersedes": 0,
            "deleted": false,
            "date_added": Time.timestamp()
          });
        });
        self.migrateBatch("post_votes.json", records);
      });
    }

    migrateCommentVotes(votes) {
      var self = this;
      var keys = Object.keys(votes);
      if (!keys.length) return;
      this.getRecords("comment_votes.json", function(container) {
        var have = {};
        container.post.forEach(function(r) { if (r.comment_uri != null) have[r.comment_uri] = true; });
        var records = [];
        keys.forEach(function(k) {
          if (have[k]) return;
          records.push({
            "key": k,                         // comment_uri -> derived post_id
            "comment_uri": k,                 // app column
            "nonce": self.randNonce(),
            "vote": votes[k],
            "clock": 1,
            "supersedes": 0,
            "deleted": false,
            "date_added": Time.timestamp()
          });
        });
        self.migrateBatch("comment_votes.json", records);
      });
    }

    submitPostVote(e) {
      var self = this;
      if (!User.requireXid(function() { self.submitPostVote(e); })) {
        return false;
      }

      var elem = $(e.currentTarget);
      elem.toggleClass("active").addClass("loading");
      var active = elem.hasClass("active");
      var post_id = elem.attr("id").match("_([0-9]+)$")[1];

      // Keep the local "my vote" set in sync so re-renders (from file_done) do
      // not drop the active state before updateMyInfo re-reads.
      if (active) { User.my_post_votes[post_id] = 1; } else { delete User.my_post_votes[post_id]; }

      // Optimistic count update.
      var current_num = parseInt(elem.find(".num").text());
      if (!current_num) current_num = 0;
      elem.find(".num").text(active ? current_num + 1 : (current_num > 1 ? current_num - 1 : ""));

      // A vote is a signed record keyed by the (integer) blog post_id: casting
      // supersedes any prior vote, retracting writes a tombstone. The node
      // union-merges, so this can never wipe the user's other votes - the old
      // blank-default sync guard is gone.
      this.saveVote("post_votes.json", post_id, active, function(res) {
        elem.removeClass("loading");
        if (res !== true) {
          // Revert the optimistic UI on a hard failure.
          elem.toggleClass("active");
          if (active) { delete User.my_post_votes[post_id]; } else { User.my_post_votes[post_id] = 1; }
          elem.find(".num").text(current_num > 0 ? current_num : "");
        }
        self.log("post vote result", res);
      });
      return false;
    }

    cleanupImages() {
      var self = this;
      this.cmd("fileGet", ["data/data.json"], function(data) {
        Page.cmd("fileList", "data/img", function(files) {
          for (var i = 0; i < files.length; i++) {
            var file = files[i];
            if (file.indexOf("post_") !== 0) continue;
            if (data.indexOf(file) === -1) {
              self.log("Deleting image", file, "...");
              self.cmd("fileDelete", "data/img/" + file);
            }
          }
        });
      });
    }

    onRequest(cmd, message) {
      if (cmd === "setSiteInfo") {
        this.actionSetSiteInfo(message);
      } else {
        this.log("Unknown command", message);
      }
    }

    actionSetSiteInfo(message) {
      this.setSiteinfo(message.params);
      this.checkPublishbar();
    }

    reloadPosts() {
      $(".posts .xid-post, .lastcomments .lastcomment:not(.template)").remove();
      this.loadData("new", () => {
        if ($("body").hasClass("page-main")) this.pageMain();
        if ($("body").hasClass("page-post")) this.pagePost();
        this.loadLastcomments();
      });
    }

    setSiteinfo(site_info) {
      var previous = this.site_info;
      var incoming_event = site_info?.event;
      if (previous && site_info) {
        site_info = Object.assign({}, previous, site_info);
        site_info.settings = Object.assign({}, previous.settings, site_info.settings);
      }
      this.site_info = site_info;
      this.blogFavicon?.refresh();
      if (previous && (previous.settings?.own !== site_info.settings?.own || previous.privatekey !== site_info.privatekey)) {
        const canEdit = this.canEditBlog();
        $(".posts .button.new").css("display", canEdit ? "inline-block" : "none");
        $(".left > .editable-edit, .post > .editable-edit").css("display", canEdit ? "" : "none");
        this.checkPublishbar();
      }
      this.authors?.refresh();
      this.blogLogo?.refresh(incoming_event?.[0] === "file_done" &&
        (incoming_event[1] === "img/avatar.svg" || incoming_event[1] === "content.json"));
      this.event_site_info.resolve(site_info);
      var post_page = $("body").hasClass("page-post");
      var identity_changed = !previous || previous.auth_address !== site_info.auth_address ||
        previous.cert_user_id !== site_info.cert_user_id;
      if (post_page || identity_changed || incoming_event?.[0] === "cert_changed") {
        // Show the selected reader's badge on the homepage too, without
        // opening the identity picker just because someone is reading.
        User.checkCert({ prompt: post_page });
      }
      if (incoming_event?.[0] === "file_done") this.refreshFile(incoming_event[1]);
      if (incoming_event?.[0] === "cert_changed" && site_info.cert_user_id) this.refreshIdentity();
    }

    refreshFile(path) {
      if (path === "data/users/content.json" || /^data\/users\/[^/]+\/posts\.json$/.test(path)) {
        this.reloadPosts();
        return;
      }
      if (path === "data/data.json") {
        this.loadData();
        if ($("body").hasClass("page-main")) this.pageMain();
        if ($("body").hasClass("page-post")) this.pagePost();
        return;
      }
      if (!/^data\/users\/[^/]+\/(data|comments|comment_votes|post_votes)\.json$/.test(path)) return;
      // A late sync of our own data.json may bring legacy items to migrate.
      if (this.site_info.auth_address && path === "data/users/" + this.recordUserDir() + "/data.json") {
        this.migrateRecords();
      }
      if ($("body").hasClass("page-post")) {
        this.pagePost();
        Comments.loadComments();
        this.loadLastcomments();
      }
      if ($("body").hasClass("page-main")) {
        RateLimit(500, () => {
          this.pageMain();
          this.loadLastcomments();
        });
      }
    }

    refreshIdentity() {
      this.initFollowButton();
      // The user just connected their xID: their signing key is available, so
      // run the additive migration for any legacy items.
      this.migrateRecords();
      var mentions_menu_elem = this.follow.feeds["Username mentions"] ? this.follow.feeds["Username mentions"][1] : null;
      if (mentions_menu_elem) {
        setTimeout(function() {
          if (!mentions_menu_elem.hasClass("selected")) {
            mentions_menu_elem.trigger("click");
          }
        }, 100);
      }
    }
  }

  window.Page = new EpixBlog();

})();
