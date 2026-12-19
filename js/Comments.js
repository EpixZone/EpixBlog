(function() {

  class Comments {
    pagePost(post_id, cb) {
      var self = this;
      this.post_id = post_id;
      this.rules = {};
      $(".button-submit-comment").off("click").on("click", function() {
        self.submitComment();
        return false;
      });
      this.loadComments("noanim", cb);
      this.autoExpand($(".comment-textarea"));

      $(".certselect").off("click").on("click", function() {
        User.triggerCertXid();
        return false;
      });

      // Delegated handler for comment reference links (reply quotes)
      $(".comments").off("click", "a[href^='#comment_']").on("click", "a[href^='#comment_']", function(e) {
        e.preventDefault();
        e.stopPropagation();
        var target_id = $(this).attr("href").substring(1);
        var target = document.getElementById(target_id);
        if (target) {
          target.scrollIntoView({behavior: "smooth", block: "center"});
          $(target).addClass("comment-highlight");
          setTimeout(function() { $(target).removeClass("comment-highlight"); }, 1500);
        }
        return false;
      });
    }

    loadComments(type, cb) {
      if (!type) type = "show";
      if (!cb) cb = false;
      var self = this;
      var query = "SELECT comment.*, " +
        "(SELECT COUNT(*) FROM comment_vote WHERE comment_vote.comment_uri = comment.post_id || '@' || comment.directory)+1 AS votes " +
        "FROM " + Page.visibleComments + " " +
        "WHERE comment.blog_post_id = " + this.post_id + " ORDER BY date_added DESC";

      Page.queryRows(query, function(comments) {
        $("#Comments_header").text(comments.length + (comments.length > 1 ? " Comments:" : " Comment:"));
        const displayed = new Set();
        for (var i = 0; i < comments.length; i++) {
          var comment = comments[i];
          var user_address = comment.directory.replace("users/", "");
          var comment_address = comment.post_id + "_" + user_address;
          displayed.add("comment_" + comment_address);
          var elem = $(document.getElementById("comment_" + comment_address));
          if (comment.archived && elem.is("[data-object]:not(.editing-object)")) {
            elem.remove();
            elem = $();
          }
          if (elem.length === 0) {
            elem = $(".comment.template").clone().removeClass("template").attr("id", "comment_" + comment_address).data("post_id", self.post_id);
            if (type !== "noanim") {
              elem.cssSlideDown();
            }
            $(".reply", elem).off("click").on("click", function(e) {
              return self.buttonReply($(e.target).parents(".comment"));
            });
          }
          self.applyCommentData(elem, comment);
          elem.appendTo(".comments");
        }
        $(".comments .comment:not(.template,.editing-object)").each(function() {
          if (!displayed.has(this.id)) $(this).remove();
        });
        setTimeout(function() {
          Page.addInlineEditors(".comments");
        }, 1000);
        if (cb) cb();
      });
    }

    applyCommentData(elem, comment) {
      if (elem.hasClass("editing-object")) return;
      var user_address = comment.directory.replace("users/", "");
      $(".comment-body", elem).html(Text.renderMarked(comment.body, {"sanitize": true}));

      // Resolve xID name for commenter
      var resolve_address = user_address;
      if (user_address === Page.site_info.xid_directory) {
        resolve_address = Page.site_info.auth_address;
      }
      elem.data("xid-author", resolve_address || "");
      User.resolveXidName(resolve_address, function(name, tld, avatar) {
        if (elem.data("xid-author") !== (resolve_address || "")) return;
        User.showCommentAvatar($(".user_name", elem), name && avatar, 20);
        if (name) {
          var display = name + "." + tld;
          $(".user_name", elem).text(display).css("color", Text.toColor(display)).attr("title", display + ": " + user_address);
        } else {
          $(".user_name", elem).text(Text.formatUsername(user_address)).css("color", Text.toColor(user_address)).attr("title", user_address);
        }
      });

      $(".added", elem).text(Time.since(comment.date_added)).attr("title", Time.date(comment.date_added, "long"));
      // Add inline editor
      if (!comment.archived && user_address === (Page.site_info.xid_directory || Page.site_info.auth_address)) {
        $(elem).attr("data-object", "Comment:" + comment.post_id).attr("data-deletable", "yes");
        $(".comment-body", elem).attr("data-editable", "body").data("content", comment.body);
      }
    }

    buttonReply(elem) {
      this.log("Reply to", elem);
      var user_name = $(".user_name", elem).text();
      var post_id = elem.attr("id");
      var body_add = "> [" + user_name + "](#" + post_id + "): ";
      var elem_quote = $(".comment-body", elem).clone();
      $("blockquote", elem_quote).remove();
      body_add += elem_quote.text().trim().replace(/\n/g, "\n> ");
      body_add += "\n\n";
      $(".comment-new .comment-textarea").val($(".comment-new .comment-textarea").val() + body_add);
      $(".comment-new .comment-textarea").trigger("input").focus();
      return false;
    }

    submitComment() {
      var self = this;
      if (this.submitting || !User.requireXid(function() { self.submitComment(); })) {
        return false;
      }

      var body = $(".comment-new .comment-textarea").val();
      if (!body) {
        $(".comment-new .comment-textarea").focus();
        return false;
      }

      this.submitting = true;
      $(".comment-new .button-submit").addClass("loading");

      // A comment is a brand-new signed record (nonce-based unique id). The node
      // fills author + post_id + sign, then UNION-merges it into comments.json,
      // so this can never overwrite another comment - the old blank-default sync
      // guard is gone.
      const author = Page.site_info.auth_address;
      if (this.draftAuthor !== author || this.draftRecord?.blog_post_id !== this.post_id) {
        this.draftAuthor = author;
        this.draftRecord = {
          nonce: Page.randNonce(), clock: Date.now(), supersedes: 0, deleted: false,
          blog_post_id: this.post_id, body: body, date_added: Time.timestamp()
        };
      } else if (body !== this.draftRecord.body) {
        const previous = this.draftRecord.clock;
        Object.assign(this.draftRecord, {body: body, supersedes: previous, clock: Math.max(previous + 1, Date.now())});
      }
      Page.saveRecord("comments.json", this.draftRecord, function(res) {
        self.submitting = false;
        $(".comment-new .button-submit").removeClass("loading");
        User.checkCert("updaterules");
        self.log("submitComment result", res);
        if (res === true) {
          self.draftRecord = null;
          const textarea = $(".comment-new .comment-textarea");
          if (textarea.val() === body) textarea.val("");
          self.loadComments();
          setTimeout(function() {
            Page.loadLastcomments();
          }, 1000);
        }
      });
    }

    autoExpand(elem) {
      var editor = elem[0];
      if (elem.height() > 0) elem.height(1);

      var self = this;
      elem.off("input").on("input", function() {
        if (editor.scrollHeight > elem.height()) {
          var old_height = elem.height();
          elem.height(1);
          var new_height = editor.scrollHeight;
          new_height += parseFloat(elem.css("borderTopWidth"));
          new_height += parseFloat(elem.css("borderBottomWidth"));
          new_height -= parseFloat(elem.css("paddingTop"));
          new_height -= parseFloat(elem.css("paddingBottom"));

          var min_height = parseFloat(elem.css("lineHeight")) * 2;
          if (new_height < min_height) new_height = min_height + 4;

          elem.height(new_height - 4);
        }
        if (User.rules.max_size) {
          if (elem.val().length > 0) {
            var current_size = User.rules.current_size + elem.val().length + 90;
          } else {
            var current_size = User.rules.current_size;
          }
        }
      });
      if (elem.height() > 0) elem.trigger("input");
      else elem.height("48px");
    }
  }

  Object.assign(Comments.prototype, LogMixin);
  window.Comments = new Comments();

})();
