package main

import (
	"archive/zip"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

// With NAVIRACK_TEST_IMPORT=1 and Docker: a real WordPress on MySQL, as another host runs it, is sent as a ZIP of its
// files and an export of its database, then served from here on MariaDB at another address.
func TestImportWordPressReal(t *testing.T) {
	if os.Getenv("NAVIRACK_TEST_IMPORT") == "" {
		t.Skip("needs Docker")
	}
	sh := func(script string) string {
		t.Helper()
		out, err := exec.Command("bash", "-c", "set -e -o pipefail\n"+script).CombinedOutput()
		if err != nil {
			t.Fatalf("%s\n%v\n%s", script, err, out)
		}
		return strings.TrimSpace(string(out))
	}
	clean := func() {
		exec.Command("bash", "-c", "docker rm -fv imp-mysql imp-maria imp-old navirack-imp; docker volume rm imp_old navirack_vol_imp; docker network rm imp").Run()
	}
	clean()
	t.Cleanup(clean)
	sh(`docker network create imp
docker run -d --name imp-mysql --network imp -e MYSQL_ROOT_PASSWORD=rootpw -e MYSQL_DATABASE=old_wp mysql:8.4
docker run -d --name imp-maria --network imp -e MARIADB_ROOT_PASSWORD=rootpw mariadb:11.4
docker run -d --name imp-old --network imp -v imp_old:/var/www/html -e WORDPRESS_DB_HOST=imp-mysql -e WORDPRESS_DB_USER=root -e WORDPRESS_DB_PASSWORD=rootpw -e WORDPRESS_DB_NAME=old_wp -e WORDPRESS_TABLE_PREFIX=old_ wordpress:php8.4-apache
docker run -d --name navirack-imp --network imp --label navirack.env=imp -v navirack_vol_imp:/var/www/html --user 33 --entrypoint sleep wordpress:php8.4-apache infinity
docker run --rm --user 0 -v navirack_vol_imp:/v --entrypoint chown wordpress:php8.4-apache -R 33:33 /v
for i in $(seq 60); do docker exec -e MYSQL_PWD=rootpw imp-mysql mysql -h127.0.0.1 -uroot -e 'SELECT 1' old_wp >/dev/null 2>&1 && docker exec -e MYSQL_PWD=rootpw imp-maria mariadb -h127.0.0.1 -uroot -e 'SELECT 1' >/dev/null 2>&1 && docker exec imp-old test -f /var/www/html/wp-config.php && break; sleep 1; done`)
	const old = "http://www.vieux-site.ci"
	wp := func(ctr, args string) string {
		t.Helper()
		return sh(`docker run --rm --volumes-from ` + ctr + ` --network container:` + ctr + ` --user 33 -e WORDPRESS_DB_HOST=imp-mysql -e WORDPRESS_DB_USER=root -e WORDPRESS_DB_PASSWORD=rootpw -e WORDPRESS_DB_NAME=old_wp -e WORDPRESS_TABLE_PREFIX=old_ wordpress:cli wp --path=/var/www/html ` + args)
	}
	// The image reads its settings from the environment: a host's own file has them written in full.
	sh(`docker exec imp-old rm /var/www/html/wp-config.php`)
	wp("imp-old", `config create --dbhost=imp-mysql --dbname=old_wp --dbuser=root --dbpass=rootpw --dbprefix=old_`)
	wp("imp-old", `core install --url=`+old+` --title='Vieux site' --admin_user=awa --admin_email=awa@vieux-site.ci --admin_password=x --skip-email`)
	wp("imp-old", `rewrite structure '/%postname%/'`)
	wp("imp-old", `config set WP_HOME `+old)
	wp("imp-old", `config set WP_CACHE true --raw`)
	wp("imp-old", `post create --post_status=publish --post_title='Nos pains' --post_name=pains --post_content='<img src="`+old+`/wp-content/uploads/a.jpg"><a href="https://vieux-site.ci/contact">Écrivez à contact@vieux-site.ci</a> é 🥖 <a href="http://www.vieux-site.ci.bo/x">le voisin</a>'`)
	wp("imp-old", `option update theme_box '{"logo":"`+old+`/logo.png","deep":{"link":"//vieux-site.ci/x"}}' --format=json`)
	wp("imp-old", `eval 'update_post_meta(1, "_elementor_data", wp_slash(json_encode(["url" => "`+old+`/b.jpg"])));'`)
	sh(`docker exec -e MYSQL_PWD=rootpw imp-mysql mysql -uroot old_wp -e "CREATE VIEW old_recent AS SELECT ID FROM old_posts"
docker exec imp-old sh -c 'cd /var/www/html && printf "%s\n" "# php -- BEGIN cPanel-generated handler" "AddHandler application/x-httpd-ea-php74___lsphp .php" >> .htaccess && printf "auto_prepend_file = /home/old/waf.php\n" > .user.ini && mkdir -p wp-content/uploads/elementor/css && echo "a{background:url(` + old + `/c.jpg)}" > wp-content/uploads/elementor/css/post-1.css && echo "<?php wp_die(1);" > wp-content/object-cache.php'`)

	// Settings that name other tables than the export holds: common after a plugin or a former host renamed them.
	wp("imp-old", `config set table_prefix wrong_ --type=variable`)
	// NAVIRACK_TEST_IMPORT_MB adds articles until the database weighs that much, half of them naming the old address.
	if mb, _ := strconv.Atoi(os.Getenv("NAVIRACK_TEST_IMPORT_MB")); mb > 0 {
		sh(fmt.Sprintf(`docker exec -e MYSQL_PWD=rootpw imp-mysql mysql -uroot old_wp -e "SET SESSION sql_mode='', cte_max_recursion_depth=10000000; INSERT INTO old_posts (post_author,post_date,post_date_gmt,post_content,post_title,post_excerpt,post_status,post_name,to_ping,pinged,post_modified,post_modified_gmt,post_content_filtered,post_type) WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<%d) SELECT 1,'2020-01-01','2020-01-01',concat(if(i%%2,'<a href=\"%s/p\">x</a> ',''),repeat(concat(md5(i),' '),124)),concat('Article ',i),'','publish',concat('article-',i),'','',now(),now(),'','post' FROM n"`, mb*250, old))
	}

	work := t.TempDir()
	src := sh(`docker volume inspect -f '{{.Mountpoint}}' imp_old`)
	files, sql := filepath.Join(work, "site.zip"), filepath.Join(work, "base.zip")
	zipTo(t, files, "public_html/", src)
	dump := filepath.Join(work, "sql", "old_wp.sql")
	os.Mkdir(filepath.Dir(dump), 0o755)
	sh(`docker exec -e MYSQL_PWD=rootpw imp-mysql mysqldump -uroot --databases old_wp > ` + dump)
	zipTo(t, sql, "", filepath.Dir(dump))

	a := &Agent{cfg: &Config{DataDir: work, VolumePattern: "navirack_vol_{slug}", ContainerLabel: "navirack.env", WebRoot: "/var/www/html", WPCLIImage: "wordpress:cli",
		MariaDB: "imp-maria", MariaDBRootPW: "rootpw", SiteUID: 33}, run: execRunner{}}
	if err := a.createDatabase("imp_db", "imp_user", "imp'pw"); err != nil {
		t.Fatal(err)
	}
	send := func(id, file string) string {
		f, err := os.Open(file)
		if err != nil {
			t.Fatal(err)
		}
		defer f.Close()
		fi, _ := f.Stat()
		if err := a.uploadStart("imp", id, fi.Size()); err != nil {
			t.Fatal(err)
		}
		piece := make([]byte, 8<<20)
		for at := int64(0); at < fi.Size(); {
			n, _ := f.ReadAt(piece, at)
			if at, err = a.uploadPiece("imp", id, at, piece[:n]); err != nil {
				t.Fatal(err)
			}
		}
		return "upload:" + id
	}
	spec := importSpec{Source: send(strings.Repeat("a", 32), files), DBSource: send(strings.Repeat("b", 32), sql), URL: "https://nouveau.example.ci",
		DB: siteDB{Host: "imp-maria", Name: "imp_db", User: "imp_user", Password: "imp'pw"}}
	start := time.Now()
	rep, err := a.importSite("imp", spec)
	var use syscall.Rusage
	syscall.Getrusage(syscall.RUSAGE_SELF, &use)
	t.Logf("%s, %d MB of memory at most: %+v", time.Since(start).Round(time.Second), use.Maxrss>>10, rep)
	if err != nil {
		t.Fatal(err)
	}
	if rep.OldURL != old || rep.TablePrefix != "old_" || rep.SQLFile != "old_wp.sql" {
		t.Fatalf("%+v", rep)
	}
	if got := sh(`docker exec navirack-imp grep -c "table_prefix = 'old_'" wp-config.php`); got != "1" {
		t.Error("table prefix not corrected")
	}
	if got := wp("navirack-imp", `option get theme_box --format=json`); got != `{"logo":"https:\/\/nouveau.example.ci\/logo.png","deep":{"link":"\/\/nouveau.example.ci\/x"}}` {
		t.Error(got)
	}
	if got := wp("navirack-imp", `post meta get 1 _elementor_data`); got != `{"url":"https:\/\/nouveau.example.ci\/b.jpg"}` {
		t.Error(got)
	}
	left := sh(`docker exec -e MYSQL_PWD=rootpw imp-maria mariadb-dump -uroot imp_db | grep -o '.\{30\}vieux-site.ci.\{3\}' | grep -v '@vieux-site.ci' | grep -v '//www.vieux-site.ci.bo' || true`)
	if left != "" {
		t.Errorf("old addresses left:\n%s", left)
	}
	if got := sh(`docker exec navirack-imp cat wp-content/uploads/elementor/css/post-1.css`); got != "a{background:url(https://nouveau.example.ci/c.jpg)}" {
		t.Error(got)
	}
	if got := sh(`docker exec navirack-imp find . ! -user 33 | head -3`); got != "" {
		t.Errorf("not owned by the site: %s", got)
	}
	// A new address that starts with the old one, in every form and in what page builders keep in JSON.
	again := filepath.Join(work, "again.sql")
	if err := a.dumpToFile("imp_db", again); err != nil {
		t.Fatal(err)
	}
	if _, err := a.replaceAddresses("imp", again, 1<<20, []string{"https://nouveau.example.ci"}, "https://nouveau.example.cim", func(int, int) {}); err != nil {
		t.Fatal(err)
	}
	if got := wp("navirack-imp", `post meta get 1 _elementor_data`) + wp("navirack-imp", `option get theme_box --format=json`) + wp("navirack-imp", "option get siteurl"); got != `{"url":"https:\/\/nouveau.example.cim\/b.jpg"}{"logo":"https:\/\/nouveau.example.cim\/logo.png","deep":{"link":"\/\/nouveau.example.cim\/x"}}https://nouveau.example.cim` {
		t.Error(got)
	}
	if got := sh(`docker exec -e MYSQL_PWD=rootpw imp-maria mariadb-dump -uroot imp_db | grep -c 'cimm\|/~' || true`); got != "0" {
		t.Errorf("%s lines wrong", got)
	}
	if err := a.dumpToFile("imp_db", again); err != nil {
		t.Fatal(err)
	}
	if _, err := a.replaceAddresses("imp", again, 1<<20, []string{"https://nouveau.example.cim"}, "https://nouveau.example.ci", func(int, int) {}); err != nil {
		t.Fatal(err)
	}
	// A file made to last is stopped, on the server too.
	if err := a.importWithin(3*time.Second, "imp_db", "imp_user", "imp'pw", strings.NewReader("SELECT SLEEP(600);\n")); err == nil {
		t.Error("waited for a file made to last")
	}
	if got := sh(`sleep 1; docker exec -e MYSQL_PWD=rootpw imp-maria mariadb -uroot -N -e "SELECT count(*) FROM information_schema.PROCESSLIST WHERE USER='imp_user'"`); got != "0" {
		t.Errorf("%s connections of the site still at work", got)
	}
	sh(`docker exec -d navirack-imp apache2-foreground; sleep 2`)
	for path, want := range map[string]string{"/pains/": `contact@vieux-site.ci</a> é 🥖 <a href="http://www.vieux-site.ci.bo/x">`, "/": "Nos pains"} {
		page := sh(`docker exec navirack-imp curl -s -H 'Host: nouveau.example.ci' -H 'X-Forwarded-Proto: https' http://127.0.0.1` + path)
		if !strings.Contains(page, want) || strings.Contains(strings.ReplaceAll(page, "//www.vieux-site.ci.bo", ""), "//www.vieux-site") || strings.Contains(page, "//vieux-site") {
			t.Errorf("%s: %.1500s", path, page)
		}
	}
}

func zipTo(t *testing.T, file, prefix, dir string) {
	t.Helper()
	f, err := os.Create(file)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	zw := zip.NewWriter(f)
	defer zw.Close()
	if err := filepath.Walk(dir, func(p string, fi os.FileInfo, err error) error {
		if err != nil || !fi.Mode().IsRegular() {
			return err
		}
		rel, _ := filepath.Rel(dir, p)
		w, err := zw.Create(prefix + filepath.ToSlash(rel))
		if err != nil {
			return err
		}
		r, err := os.Open(p)
		if err != nil {
			return err
		}
		defer r.Close()
		_, err = io.Copy(w, r)
		return err
	}); err != nil {
		t.Fatal(err)
	}
}
