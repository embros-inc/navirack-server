"""Page cache of WordPress (packs/php/images/prepend/page-cache.php) against a real site: what is personal is never kept.
Usage: python3 e2e/page-cache/test.py <address of the site container> [its name]
The site: http://pc.test, WordPress with WooCommerce, permalinks /%postname%/, administrator boss / Essai-pc-2026, product 10
(« Tasse », stock managed), post 11 « secret » (password x1, text CONTENU-PROTEGE), post 12 « article », posts t-cookie,
t-session, t-const, t-nocache, t-vary, t-json, t-500, t-plain, t-taken, t-big (no page needed for t-big, t-ip, t-due and t-done), pages « membres » and « acces » holding
[woocommerce_my_account], and mu-plugin.php in wp-content/mu-plugins."""
import http.client,sys,re,urllib.parse as U,time,threading
IP=sys.argv[1]; bad=0
class C:
    def __init__(s,**h): s.jar={}; s.h={'Host':'pc.test','User-Agent':'Mozilla/5.0 X11','Accept-Language':'fr',**h}
    def r(s,m,p,b=None,**h):
        c=http.client.HTTPConnection(IP,8080,timeout=30); hd={**s.h,**h}
        if s.jar: hd['Cookie']='; '.join(f'{k}={v}' for k,v in s.jar.items())
        if b is not None: b=U.urlencode(b); hd['Content-Type']='application/x-www-form-urlencoded'
        c.request(m,p,b,hd); x=c.getresponse(); t=x.read().decode('utf8','replace')
        for k,v in x.getheaders():
            if k.lower()=='set-cookie':
                n,val=v.split(';')[0].split('=',1); s.jar[n]=val
        return x.status,x.getheader('X-Navirack-Cache'),t,x
    def g(s,p,**h): return s.r('GET',p,**h)
def ok(n,c,x=''):
    global bad
    if not c: bad+=1
    print('ok  ' if c else 'FAIL',n,x if not c else '')
never=lambda p,**h:[C(**h).g(p)[1] for _ in range(3)]
for p in ['/cart/','/checkout/','/my-account/','/membres/','/acces/','/wp-login.php','/wp-json/wp/v2/posts','/?s=tasse','/inexistant/','/feed/','/wp-admin/','/t-cookie/','/t-session/','/t-const/','/t-nocache/','/t-vary/','/t-json/','/t-500/','/article/?x=1','//article/','/wp-cron.php','/xmlrpc.php']:
    r=never(p); ok('never kept '+p,'HIT' not in r,r)
for p in ['/','/t-plain/','/sample-page/','/product/tasse/','/shop/']:
    r=never(p); ok('kept '+p,r[-1]=='HIT',r)
for h in [dict(Authorization='Basic x'),{'X-Forwarded-Host':'evil.test'},{'X-Original-URL':'/a'},{'X-HTTP-Method-Override':'POST'},{'Cookie':'foo=1'},{'Cookie':'wordpress_logged_in_x=1'},{'Cookie':'wp-postpass_1=1'}]:
    ok('bypass '+str(h),C(**h).g('/t-plain/')[1]=='BYPASS')
ok('harmless cookies',C(Cookie='_ga=1; _fbp=2').g('/t-plain/')[1]=='HIT')
ok('other host apart',C(Host='h%d.test'%time.time()).g('/t-plain/')[1]!='HIT')
C().g('/article/?utm_source=zzz'); ok('utm never kept','zzz' not in C().g('/article/')[2]); C().g('/article/'); ok('utm gets kept page',C().g('/article/?utm_source=a')[1]=='HIT')
s,h,t,x=C().r('HEAD','/article/'); ok('HEAD',s==200 and t=='')

# protected post
v=C(); a=v.g('/secret/'); ok('form shown','post-password' in a[2] and 'CONTENU-PROTEGE' not in a[2])
v.r('POST','/wp-login.php?action=postpass',{'post_password':'x1'}); b=v.g('/secret/'); ok('content with password','CONTENU-PROTEGE' in b[2] and b[1]=='BYPASS',b[1])
ok('others never get it',all('CONTENU-PROTEGE' not in C().g('/secret/')[2] for _ in range(4)))
# cart
A=C(); A.g('/?add-to-cart=10'); cA=A.g('/cart/'); ok('buyer has a cookie',any('woocommerce' in k for k in A.jar),A.jar); ok('buyer bypass',A.g('/shop/')[1]=='BYPASS')
B=C(); [B.g(p) for p in ['/','/shop/','/cart/']]; ok('other visitor got no cart',not any('cart' in k or 'session' in k for k in B.jar),B.jar)
# admin
L=C(); L.g('/wp-login.php'); L.r('POST','/wp-login.php',{'log':'boss','pwd':'Essai-pc-2026','wp-submit':'x','testcookie':'1'}); q=L.g('/article/'); ok('admin sees the bar','wpadminbar' in q[2] and q[1]=='BYPASS',q[1])
ok('visitor never does',all('wpadminbar' not in C().g('/article/')[2] for _ in range(3)))
# change
C().g('/article/'); ok('kept before the change',C().g('/article/')[1]=='HIT')
N=L.g('/wp-admin/admin-ajax.php?action=rest-nonce')[2].strip()
mark='VERSION-%d'%time.time(); r=L.r('POST','/wp-json/wp/v2/posts/12',{'content':mark},**{'X-WP-Nonce':N}); ok('change saved',r[0]==200,r[2][:200])
z=C().g('/article/'); ok('seen at once',mark in z[2],z[1])
C().g('/article/'); ok('kept again',C().g('/article/')[1]=='HIT')
ok('mobile apart',C(**{'User-Agent':'iPhone Mobile'}).g('/article/')[1]=='MISS'); r=L.r('POST','/wp-json/wp/v2/posts/12',{'status':'draft'},**{'X-WP-Nonce':N}); z=C().g('/article/'); ok('unpublished at once',z[0]==404,z[0]); L.r('POST','/wp-json/wp/v2/posts/12',{'status':'publish'},**{'X-WP-Nonce':N}); ok('published again',C().g('/article/')[0]==200)

# comment, stock, setting, theme customisation
def primed(p): C().g(p); return C().g(p)[1]=='HIT'
ok('primed',primed('/product/tasse/'))
r=L.r('POST','/wp-json/wp/v2/comments',{'post':12,'content':'bravo%d'%time.time()},**{'X-WP-Nonce':N}); ok('comment forgets',r[0]==201 and C().g('/product/tasse/')[1]=='MISS',r[2][:100])
primed('/product/tasse/'); r=L.r('POST','/wp-json/wp/v2/settings',{'title':'PC2%d'%time.time()},**{'X-WP-Nonce':N}); ok('setting forgets',r[0]==200 and C().g('/product/tasse/')[1]=='MISS',r[0])
primed('/product/tasse/'); r=L.r('POST','/wp-json/wc/v3/products/10',{'stock_quantity':str(int(time.time())%1000+1)},**{'X-WP-Nonce':N}); ok('stock forgets',r[0]==200 and C().g('/product/tasse/')[1]=='MISS',r[0])
primed('/product/tasse/'); C().g('/cart/'); A.g('/?add-to-cart=10'); ok('a buyer does not empty it',C().g('/product/tasse/')[1]=='HIT')
# wp-admin, comment form, scheduled post, WP-CLI: scripts other than the front page
P='/product/tasse/'; gone=lambda: C().g(P)[1]=='MISS'
def fields(page):
    return dict(re.findall(r'<input[^>]*name=["\']([^"\']+)["\'][^>]*value=["\']([^"\']*)["\']',page))
primed(P); L.g('/wp-admin/edit.php'); ok('opening the administration empties nothing',C().g(P)[1]=='HIT')
l=L.g('/wp-admin/edit.php')[2]; inline=re.search(r'name="_inline_edit" value="([0-9a-f]+)"',l).group(1)
primed(P); r=L.r('POST','/wp-admin/admin-ajax.php',{'action':'inline-save','_inline_edit':inline,'post_ID':12,'post_type':'post','post_title':'RAPIDE%d'%time.time(),'_status':'publish','post_name':'article','post_view':'list','comment_status':'open','screen':'edit-post'},Referer='http://pc.test/wp-admin/edit.php')
ok('quick edit forgets',r[0]==200 and 'RAPIDE' in r[2] and gone() and 'RAPIDE' in C().g('/article/')[2],(r[0],r[2][:200]))
q=fields(L.g('/wp-admin/options-general.php')[2]); mark='TITRE%d'%time.time()
primed(P); r=L.r('POST','/wp-admin/options.php',{**{k:v for k,v in q.items() if k in ('_wpnonce','siteurl','home','new_admin_email','admin_email','start_of_week')},'option_page':'general','action':'update','blogname':mark,'date_format':'Y-m-d','time_format':'H:i','timezone_string':'UTC'},Referer='http://pc.test/wp-admin/options-general.php')
ok('settings page forgets',gone() and mark in C().g(P)[2],r[0])
time.sleep(16); c=C(); primed(P); r=c.r('POST','/wp-comments-post.php',{'comment_post_ID':12,'author':'Zoe','email':'zoe@pc.test','comment':'attente%d'%time.time()}); ok('a comment waiting for approval empties nothing',r[0]==302 and C().g(P)[1]=='HIT',r[0])
primed(P); r=L.r('POST','/wp-comments-post.php',{'comment_post_ID':12,'comment':'direct%d'%time.time()}); ok('comment form forgets',r[0]==302 and gone(),r[0])
if len(sys.argv)>2: # name of the container
    import subprocess
    wp=lambda *a:subprocess.run(['docker','exec','-u','www-data',sys.argv[2],'wp','--path=/var/www/html',*a],capture_output=True,text=True)
    t=time.strftime('%Y-%m-%dT%H:%M:%S',time.gmtime(time.time()+65)); mark='PROGRAMME%d'%time.time()
    r=L.r('POST','/wp-json/wp/v2/posts',{'title':mark,'status':'future','date_gmt':t},**{'X-WP-Nonce':N}); ok('scheduled','"future"' in r[2],r[2][:150])
    time.sleep(62); primed(P); time.sleep(5); wp('--exec=define("DOING_CRON",true);','transient','set','doing_cron','1234.5'); r=C().r('POST','/wp-cron.php?doing_wp_cron=1234.5'); time.sleep(3); ok('scheduled post forgets',gone(),r[:3])
    mark='CLI%d'%time.time(); primed(P); r=wp('option','update','blogname',mark); ok('WP-CLI forgets',mark in C().g(P)[2],r.stderr[-200:])
    primed(P); r=wp('cron','event','run','--all'); ok('scheduled tasks without a change empty nothing',C().g(P)[1]=='HIT',r.stderr[-200:])
# extensions that take the page back, and large answers
r=never('/t-taken/'); ok('a page an extension changes at the end is never kept unchanged',all('AVANT' not in C().g('/t-taken/')[2] for _ in range(3)),r)
s,h,t,x=C().g('/t-big/'); ok('150 MB go out with 128 MB of memory',s==200 and len(t)==150*2**20 and h!='HIT',(s,len(t)))

# visitor's address: Cloudflare is believed, nobody else, and no header that merely looks like Cloudflare's
who=lambda **h:C().r('GET','/t-ip/',**{k.replace('__','-'):v for k,v in h.items()})[2].strip()
ok('visitor behind Cloudflare',who(X__Forwarded__For='104.16.3.3',CF__Connecting__IP='198.51.100.7')=='198.51.100.7')
ok('header forged without Cloudflare',who(X__Forwarded__For='203.0.113.9',CF__Connecting__IP='198.51.100.7')=='203.0.113.9')
r=who(X__Forwarded__For='104.16.3.3',CF__Connecting__IP='198.51.100.7',CF_Connecting_IP='9.9.9.9'); ok('forged with underscores',r=='198.51.100.7',r)

# due tasks: started by the visit, not waited for (http://pc.test answers nothing from inside the container)
k='k%d'%time.time(); C().g('/t-ip/'); t0=time.time(); r=C().g('/t-due/?k='+k); d=time.time()-t0; time.sleep(5)
ok('a due task does not hold the page',r[2]=='planned' and d<.8,(r[2][:60],d)); ok('and it runs',C().g('/t-done/')[2]==k)

VARY=('date','x-navirack-cache','age')
a=C().g('/t-plain/'); b=C().g('/t-plain/'); ok('same page, same headers',a[2]==b[2] and b[1]=='HIT' and {k:v for k,v in a[3].getheaders() if k.lower() not in VARY}=={k:v for k,v in b[3].getheaders() if k.lower() not in VARY},(a[1],b[1],len(a[2]),len(b[2]),a[3].getheaders(),b[3].getheaders()))
print('bad',bad)
sys.exit(1 if bad else 0)
